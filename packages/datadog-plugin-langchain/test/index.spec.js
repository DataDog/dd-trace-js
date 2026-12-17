'use strict'

const assert = require('node:assert/strict')
const { inspect } = require('node:util')

const { after, before, beforeEach, describe, it } = require('mocha')
const semifies = require('semifies')

const { assertObjectContains, useEnv } = require('../../../integration-tests/helpers')
const iastFilter = require('../../dd-trace/src/appsec/iast/taint-tracking/filter')
const agent = require('../../dd-trace/test/plugins/agent')
const { withVersions } = require('../../dd-trace/test/setup/mocha')

const isDdTrace = iastFilter.isDdTrace

describe('Plugin', () => {
  let langchainOpenai
  let langchainAnthropic
  let langchainGoogleGenAI

  let langchainMessages
  let langchainOutputParsers
  let langchainPrompts
  let langchainRunnables
  let langchainTools
  let MemoryVectorStore

  let langchainAnthropicVersion

  useEnv({
    OPENAI_API_KEY: '<not-a-real-key>',
    ANTHROPIC_API_KEY: '<not-a-real-key>',
    GOOGLE_API_KEY: '<not-a-real-key>',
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

  // OpenAI retired every legacy completions model, so the `llm` tests run against a canned completions response
  // instead of a cassette.
  function getLangChainOpenAiLlm (options = {}) {
    const fetch = async (url, init) => {
      const { prompt, n = 1 } = JSON.parse(init.body)
      const prompts = Array.isArray(prompt) ? prompt : [prompt]
      const choices = prompts.flatMap((_, promptIndex) => Array.from({ length: n }, (_, choice) => ({
        text: `4 (${promptIndex}.${choice})`,
        index: promptIndex * n + choice,
        logprobs: null,
        finish_reason: 'stop',
      })))

      return new Response(JSON.stringify({
        id: 'cmpl-test',
        object: 'text_completion',
        created: 1,
        model: options.model,
        choices,
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
      }), { headers: { 'content-type': 'application/json' } })
    }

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

  function getLangChainGoogleGenAIClient (type = 'embedding', options = {}) {
    Object.assign(options, {
      baseUrl: 'http://127.0.0.1:9126/vcr/genai',
    })

    if (type === 'embedding') {
      return new langchainGoogleGenAI.GoogleGenerativeAIEmbeddings(options)
    }

    throw new Error(`Invalid type: ${type}`)
  }

  describe('@langchain/google-genai', () => {
    withVersions('langchain', '@langchain/google-genai', (version) => {
      before(() => agent.load('langchain'))
      after(() => agent.close())
      beforeEach(() => {
        langchainGoogleGenAI = require(`../../../versions/@langchain/google-genai@${version}`).get()
      })

      describe('@langchain/google-genai', () => {
        it('instruments a langchain google-genai embedQuery call', async function () {
          const embeddings = getLangChainGoogleGenAIClient('embedding', {
            model: 'text-embedding-004',
            taskType: 'RETRIEVAL_DOCUMENT',
            title: 'Document title',
          })

          if (version === '0.1.0') {
            // This version does not forward baseUrl to the Google client.
            embeddings.client.requestOptions = { baseUrl: 'http://127.0.0.1:9126/vcr/genai' }
          }

          const checkTraces = agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0].length, 1)

              const span = traces[0][0]
              assertObjectContains(span, {
                name: 'langchain.request',
                resource: 'langchain.embeddings.GoogleGenerativeAIEmbeddings',
                meta: {
                  'langchain.request.provider': 'googlegenerativeai',
                  'langchain.request.model': 'text-embedding-004',
                  'langchain.request.type': 'embedding',
                },
              })
            })

          const query = 'Hello, world!'
          const result = await embeddings.embedQuery(query)
          assert.strictEqual(result.length, 768)

          await checkTraces
        })
      })
    })
  })

  describe('langchain', () => {
    withVersions('langchain', ['@langchain/core'], (version, _, realVersion) => {
      before(() => {
        iastFilter.isDdTrace = file => {
          if (file.includes('dd-trace-js/versions/')) {
            return false
          }
          return isDdTrace(file)
        }
        return agent.load('langchain')
      })

      after(() => {
        iastFilter.isDdTrace = isDdTrace
        // wiping in order to read new env vars for the config each time
        return agent.close()
      })

      beforeEach(() => {
        langchainOpenai = require(`../../../versions/langchain@${version}`)
          .get('@langchain/openai')
        langchainAnthropic = require(`../../../versions/@langchain/anthropic@${version}`).get()

        langchainAnthropicVersion = require(`../../../versions/@langchain/anthropic@${version}`).version()

        // need to specify specific import in `get(...)`
        langchainMessages = require(`../../../versions/@langchain/core@${version}`).get('@langchain/core/messages')
        langchainOutputParsers = require(`../../../versions/@langchain/core@${version}`)
          .get('@langchain/core/output_parsers')
        langchainPrompts = require(`../../../versions/@langchain/core@${version}`).get('@langchain/core/prompts')
        langchainRunnables = require(`../../../versions/@langchain/core@${version}`).get('@langchain/core/runnables')

        langchainTools = require(`../../../versions/@langchain/core@${version}`)
          .get('@langchain/core/tools')

        if (semifies(realVersion, '>=1.0')) {
          MemoryVectorStore = require('../../../versions/@langchain/classic@1')
            .get('@langchain/classic/vectorstores/memory')
            .MemoryVectorStore
        } else {
          MemoryVectorStore = require(`../../../versions/langchain@${version}`)
            .get('langchain/vectorstores/memory')
            .MemoryVectorStore
        }
      })

      describe('llm', () => {
        it('does not tag output on error', async () => {
          const checkTraces = agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0].length, 1)

              const span = traces[0][0]

              const langchainResponseRegex = /^langchain\.response\.completions\./
              const hasMatching = Object.keys(span.meta).some(key => langchainResponseRegex.test(key))

              assert.strictEqual(hasMatching, false)

              assert.ok(Object.hasOwn(span.meta, 'error.message'), `Available keys: ${inspect(Object.keys(span.meta))}`)
              assert.ok(Object.hasOwn(span.meta, 'error.type'), `Available keys: ${inspect(Object.keys(span.meta))}`)
              assert.ok(Object.hasOwn(span.meta, 'error.stack'), `Available keys: ${inspect(Object.keys(span.meta))}`)
            })

          try {
            const llm = getLangChainOpenAiClient('llm',
              { model: 'text-embedding-3-small', maxRetries: 0 }
            ) // use this bad model (embedding model not compatible)
            await llm.generate(['what is 2 + 2?'])
          } catch {}

          await checkTraces
        })

        it('instruments a langchain llm call for a single prompt', async () => {
          const llm = getLangChainOpenAiLlm({ model: 'gpt-3.5-turbo-instruct' })
          const checkTraces = agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0].length, 1)
              const span = traces[0][0]

              assertObjectContains(span, {
                name: 'langchain.request',
                resource: 'langchain.llms.openai.OpenAI',
                meta: {
                  'langchain.request.provider': 'openai',
                  'langchain.request.model': 'gpt-3.5-turbo-instruct',
                  'langchain.request.type': 'llm',
                },
              })
            })

          const result = await llm.generate(['what is 2 + 2?'])

          assert.ok(result.generations[0][0].text)

          await checkTraces
        })

        it('instruments a langchain openai llm call for multiple prompts', async () => {
          const checkTraces = agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0].length, 1)
              const span = traces[0][0]
              assertObjectContains(span.meta, {
                'langchain.request.provider': 'openai',
                'langchain.request.model': 'gpt-3.5-turbo-instruct',
              })
            })

          const llm = getLangChainOpenAiLlm({ model: 'gpt-3.5-turbo-instruct' })
          const result = await llm.generate(['what is 2 + 2?', 'what is the circumference of the earth?'])

          assert.ok(result.generations[0][0].text)
          assert.ok(result.generations[1][0].text)

          await checkTraces
        })

        it('instruments a langchain openai llm call for a single prompt and multiple responses', async () => {
          const checkTraces = agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0].length, 1)
              const span = traces[0][0]

              assertObjectContains(span.meta, {
                'langchain.request.provider': 'openai',
                'langchain.request.model': 'gpt-3.5-turbo-instruct',
              })
            })

          const llm = getLangChainOpenAiLlm({ model: 'gpt-3.5-turbo-instruct', n: 2 })
          const result = await llm.generate(['what is 2 + 2?'])

          assert.ok(result.generations[0][0].text)
          assert.ok(result.generations[0][1].text)

          await checkTraces
        })
      })

      describe('chat model', () => {
        it('does not tag output on error', async () => {
          const checkTraces = agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0].length, 1)

              const span = traces[0][0]

              const langchainResponseRegex = /^langchain\.response\.completions\./
              const hasMatching = Object.keys(span.meta).some(key => langchainResponseRegex.test(key))
              assert.strictEqual(hasMatching, false)

              assert.ok(Object.hasOwn(span.meta, 'error.message'), `Available keys: ${inspect(Object.keys(span.meta))}`)
              assert.ok(Object.hasOwn(span.meta, 'error.type'), `Available keys: ${inspect(Object.keys(span.meta))}`)
              assert.ok(Object.hasOwn(span.meta, 'error.stack'), `Available keys: ${inspect(Object.keys(span.meta))}`)
            })

          try {
            const chatModel = getLangChainOpenAiClient('chat', { model: 'gpt-3.5-turbo-instruct', maxRetries: 0 })
            await chatModel.invoke('Hello!')
          } catch {}

          await checkTraces
        })

        it('instruments a langchain openai chat model call for a single string prompt', async () => {
          const checkTraces = agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0].length, 1)
              const span = traces[0][0]

              assertObjectContains(span, {
                name: 'langchain.request',
                resource: 'langchain.chat_models.openai.ChatOpenAI',
                meta: {
                  'langchain.request.provider': 'openai',
                  'langchain.request.model': 'gpt-4.1',
                  'langchain.request.type': 'chat_model',
                },
              })
            })

          const chatModel = getLangChainOpenAiClient('chat', { model: 'gpt-4.1' })
          const result = await chatModel.invoke('Hello!')

          assert.ok(result.content)

          await checkTraces
        })

        it('instruments a langchain openai chat model call for a JSON message input', async () => {
          const checkTraces = agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0].length, 1)
              const span = traces[0][0]

              assertObjectContains(span.meta, {
                'langchain.request.provider': 'openai',
                'langchain.request.model': 'gpt-4.1',
              })
            })

          const chatModel = getLangChainOpenAiClient('chat', { model: 'gpt-4.1' })
          const messages = [
            { role: 'system', content: 'You only respond with one word answers' },
            { role: 'human', content: 'Hello!' },
          ]

          const result = await chatModel.invoke(messages)
          assert.ok(result.content)

          await checkTraces
        })

        it('instruments a langchain openai chat model call for a BaseMessage-like input', async () => {
          const checkTraces = agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0].length, 1)
              const span = traces[0][0]

              assertObjectContains(span.meta, {
                'langchain.request.provider': 'openai',
                'langchain.request.model': 'gpt-4.1',
              })
            })

          const chatModel = getLangChainOpenAiClient('chat', { model: 'gpt-4.1' })
          const messages = [
            new langchainMessages.SystemMessage('You only respond with one word answers'),
            new langchainMessages.HumanMessage('Hello!'),
          ]
          const result = await chatModel.invoke(messages)

          assert.ok(result.content)

          await checkTraces
        })

        it('instruments a langchain openai chat model call with tool calls', async () => {
          const checkTraces = agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0].length, 1)
              const span = traces[0][0]

              assertObjectContains(span.meta, {
                'langchain.request.provider': 'openai',
                'langchain.request.model': 'gpt-4.1',
              })
            })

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

          const result = await modelWithTools.invoke('My name is SpongeBob and I live in Bikini Bottom.')
          assert.strictEqual(result.tool_calls.length, 1)
          assert.strictEqual(result.tool_calls[0].name, 'extract_fictional_info')

          await checkTraces
        })

        it('instruments a langchain anthropic chat model call', async () => {
          const checkTraces = agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0].length, 1)
              const span = traces[0][0]

              assertObjectContains(span, {
                name: 'langchain.request',
                resource: 'langchain.chat_models.anthropic.ChatAnthropic',
                meta: {
                  'langchain.request.provider': 'anthropic',
                  'langchain.request.type': 'chat_model',
                },
              })

              assert.ok(
                Object.hasOwn(span.meta, 'langchain.request.model'),
                `Available keys: ${inspect(Object.keys(span.meta))}`
              )
            })

          const modelName =
            semifies(langchainAnthropicVersion, '>=1.3.22') ? 'claude-haiku-4-5-20251001' : 'claude-3-5-sonnet-20241022'

          const chatModel = getLangChainAnthropicClient('chat', { modelName })

          const result = await chatModel.invoke('Hello!')
          assert.ok(result.content)

          await checkTraces
        })
      })

      describe('chain', () => {
        it('does not tag output on error', async () => {
          const checkTraces = agent
            .assertSomeTraces(traces => {
              assert.strictEqual(traces[0].length, 2)

              const chainSpan = traces[0][0]

              const langchainResponseRegex = /^langchain\.response\.outputs\./

              const hasMatching = Object.keys(chainSpan.meta).some(key => langchainResponseRegex.test(key))
              assert.strictEqual(hasMatching, false)

              assert.ok(
                Object.hasOwn(chainSpan.meta, 'error.message'),
                `Available keys: ${inspect(Object.keys(chainSpan.meta))}`
              )
              assert.ok(
                Object.hasOwn(chainSpan.meta, 'error.type'),
                `Available keys: ${inspect(Object.keys(chainSpan.meta))}`
              )
              assert.ok(
                Object.hasOwn(chainSpan.meta, 'error.stack'),
                `Available keys: ${inspect(Object.keys(chainSpan.meta))}`
              )
            })

          try {
            // use a bad model
            const model = getLangChainOpenAiClient('chat', { model: 'gpt-3.5-turbo-instruct', maxRetries: 0 })
            const parser = new langchainOutputParsers.StringOutputParser()

            const chain = model.pipe(parser)

            await chain.invoke('Hello!')
          } catch {}

          await checkTraces
        })

        it('instruments a langchain chain with a single openai chat model call', async () => {
          const checkTraces = agent
            .assertSomeTraces(traces => {
              const spans = traces[0]
              assert.strictEqual(spans.length, 2)

              const chainSpan = spans[0]
              // we already check the chat model span in previous tests
              assert.strictEqual(spans[1].resource, 'langchain.chat_models.openai.ChatOpenAI')

              assertObjectContains(chainSpan, {
                name: 'langchain.request',
                resource: 'langchain_core.runnables.RunnableSequence',
                meta: {
                  'langchain.request.type': 'chain',
                },
              })
            })

          const model = getLangChainOpenAiClient('chat', { model: 'gpt-4.1' })
          const parser = new langchainOutputParsers.StringOutputParser()

          const chain = model.pipe(parser)
          const messages = [
            new langchainMessages.SystemMessage('You only respond with one word answers'),
            new langchainMessages.HumanMessage('Hello!'),
          ]
          const result = await chain.invoke(messages)

          assert.ok(result)

          await checkTraces
        })

        it('instruments a complex langchain chain', async () => {
          const prompt = langchainPrompts.ChatPromptTemplate.fromTemplate(
            'Tell me a short joke about {topic} in the style of {style}'
          )

          const model = getLangChainOpenAiClient('chat', { model: 'gpt-4.1' })

          const parser = new langchainOutputParsers.StringOutputParser()

          const chain = langchainRunnables.RunnableSequence.from([
            {
              topic: new langchainRunnables.RunnablePassthrough(),
              style: new langchainRunnables.RunnablePassthrough(),
            },
            prompt,
            model,
            parser,
          ])

          const checkTraces = agent
            .assertSomeTraces(traces => {
              const spans = traces[0]
              assert.strictEqual(spans.length, 2)

              const chainSpan = spans[0]
              // we already check the chat model span in previous tests
              assert.strictEqual(spans[1].resource, 'langchain.chat_models.openai.ChatOpenAI')

              assertObjectContains(chainSpan.meta, {
                'langchain.request.type': 'chain',
              })
            })

          const result = await chain.invoke({ topic: 'chickens', style: 'dad joke' })

          assert.ok(result)

          await checkTraces
        })

        it('instruments a batched call', async () => {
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

          const checkTraces = agent
            .assertSomeTraces(traces => {
              const spans = traces[0]
              assert.strictEqual(spans.length, 3) // 1 chain + 2 chat model

              const chainSpan = spans[0]

              assertObjectContains(chainSpan.meta, {
                'langchain.request.type': 'chain',
              })
            })

          const result = await chain.batch(['chickens', 'dogs'])

          assert.strictEqual(result.length, 2)
          assert.ok(result[0])
          assert.ok(result[1])

          await checkTraces
        })

        it('instruments a chain with a JSON output parser and tags it correctly', async function () {
          if (!langchainOutputParsers.JsonOutputParser) this.skip()

          const checkTraces = agent
            .assertSomeTraces(traces => {
              const spans = traces[0]
              assert.strictEqual(spans.length, 2) // 1 chain + 1 chat model

              const chainSpan = spans[0]

              assertObjectContains(chainSpan.meta, {
                'langchain.request.type': 'chain',
              })
            })

          const parser = new langchainOutputParsers.JsonOutputParser()
          const model = getLangChainOpenAiClient('chat', { model: 'gpt-4.1' })

          // @langchain/core 1.4 rejects messages built by the older core the OpenAI package is pinned to,
          // so hand the parser text, which it accepts from any core.
          const chain = semifies(realVersion, '>=1.4.0')
            ? model.pipe(langchainRunnables.RunnableLambda.from(message => message.content)).pipe(parser)
            : model.pipe(parser)

          const response = await chain.invoke('Generate a JSON object with name and age.')
          assert.ok(
            response != null && typeof response === 'object',
            `Expected a non-null object, got: ${inspect(response)}`
          )

          await checkTraces
        })
      })

      describe('embeddings', () => {
        describe('@langchain/openai', () => {
          it('does not tag output on error', async () => {
            const checkTraces = agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0].length, 1)

                const span = traces[0][0]

                assert.ok(!('langchain.response.outputs.embedding_length' in span.meta))

                assert.ok(
                  Object.hasOwn(span.meta, 'error.message'),
                  `Available keys: ${inspect(Object.keys(span.meta))}`
                )
                assert.ok(Object.hasOwn(span.meta, 'error.type'), `Available keys: ${inspect(Object.keys(span.meta))}`)
                assert.ok(Object.hasOwn(span.meta, 'error.stack'), `Available keys: ${inspect(Object.keys(span.meta))}`)
              })

            try {
              // use a bad model
              const embeddings = getLangChainOpenAiClient('embedding', { model: 'gpt-3.5-turbo-instruct' })
              await embeddings.embedQuery('Hello, world!')
            } catch {}

            await checkTraces
          })

          it('instruments a langchain openai embedQuery call', async () => {
            const embeddings = getLangChainOpenAiClient('embedding')

            const checkTraces = agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0].length, 1)
                const span = traces[0][0]

                assertObjectContains(span, {
                  name: 'langchain.request',
                  resource: 'langchain.embeddings.openai.OpenAIEmbeddings',
                  meta: {
                    'langchain.request.provider': 'openai',
                    'langchain.request.model': 'text-embedding-ada-002',
                    'langchain.request.type': 'embedding',
                  },
                })
              })

            const query = 'Hello, world!'
            const result = await embeddings.embedQuery(query)

            assert.strictEqual(result.length, 1536)

            await checkTraces
          })

          it('instruments a langchain openai embedDocuments call', async () => {
            const checkTraces = agent
              .assertSomeTraces(traces => {
                assert.strictEqual(traces[0].length, 1)
                const span = traces[0][0]

                assertObjectContains(span.meta, {
                  'langchain.request.type': 'embedding',
                  'langchain.request.provider': 'openai',
                  'langchain.request.model': 'text-embedding-ada-002',
                })
              })

            const embeddings = getLangChainOpenAiClient('embedding')

            const documents = ['Hello, world!', 'Goodbye, world!']
            const result = await embeddings.embedDocuments(documents)

            assert.strictEqual(result.length, 2)
            assert.strictEqual(result[0].length, 1536)
            assert.strictEqual(result[1].length, 1536)

            await checkTraces
          })
        })
      })

      describe('tools', () => {
        it('traces a tool call', async function () {
          if (!langchainTools?.tool) this.skip()

          const myTool = langchainTools.tool(
            () => 'Hello, world!',
            {
              name: 'myTool',
              description: 'A tool that returns a greeting',
            }
          )

          const checkTraces = agent.assertSomeTraces(traces => {
            const span = traces[0][0]

            assert.strictEqual(span.name, 'langchain.request')
            assert.match(span.resource, /^langchain\.tools\.[^.]+\.myTool$/)
          })
          const result = await myTool.invoke()
          assert.strictEqual(result, 'Hello, world!')

          await checkTraces
        })

        it('traces a tool call with an error', async function () {
          if (!langchainTools?.tool) this.skip()

          const myTool = langchainTools.tool(
            () => { throw new Error('This is a test error') },
            {
              name: 'myTool',
              description: 'A tool that throws an error',
            }
          )

          const checkTraces = agent.assertSomeTraces(traces => {
            const span = traces[0][0]

            assert.strictEqual(span.name, 'langchain.request')
            assert.match(span.resource, /^langchain\.tools\.[^.]+\.myTool$/)

            assert.ok(Object.hasOwn(span.meta, 'error.message'), `Available keys: ${inspect(Object.keys(span.meta))}`)
            assert.ok(Object.hasOwn(span.meta, 'error.type'), `Available keys: ${inspect(Object.keys(span.meta))}`)
            assert.ok(Object.hasOwn(span.meta, 'error.stack'), `Available keys: ${inspect(Object.keys(span.meta))}`)
          })

          try {
            await myTool.invoke()
            assert.fail('Expected an error to be thrown')
          } catch {}

          await checkTraces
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
            id: '1',
          }

          return vectorstore.addDocuments([document])
        })

        it('traces a vectorstore similaritySearch call', async () => {
          const checkTraces = agent.assertSomeTraces(traces => {
            const spans = traces[0]

            assert.strictEqual(spans.length, 2)

            const vectorstoreSpan = spans[0]
            const embeddingSpan = spans[1]

            assert.strictEqual(vectorstoreSpan.name, 'langchain.request')
            assert.strictEqual(vectorstoreSpan.resource, 'langchain.vectorstores.memory.MemoryVectorStore')

            assert.strictEqual(embeddingSpan.name, 'langchain.request')
            assert.strictEqual(embeddingSpan.resource, 'langchain.embeddings.openai.OpenAIEmbeddings')
          }, { spanResourceMatch: /langchain\.vectorstores\.memory\.MemoryVectorStore/ })
          // we need the spanResourceMatch, otherwise we'll match from the beforeEach

          const result = await vectorstore.similaritySearch('The powerhouse of the cell is the mitochondria', 2)
          assert.ok(result)

          await checkTraces
        })

        it('traces a vectorstore similaritySearchWithScore call', async () => {
          const checkTraces = agent.assertSomeTraces(traces => {
            const spans = traces[0]

            assert.strictEqual(spans.length, 2)

            const vectorstoreSpan = spans[0]
            const embeddingSpan = spans[1]

            assert.strictEqual(vectorstoreSpan.name, 'langchain.request')
            assert.strictEqual(vectorstoreSpan.resource, 'langchain.vectorstores.memory.MemoryVectorStore')

            assert.strictEqual(embeddingSpan.name, 'langchain.request')
            assert.strictEqual(embeddingSpan.resource, 'langchain.embeddings.openai.OpenAIEmbeddings')
          }, { spanResourceMatch: /langchain\.vectorstores\.memory\.MemoryVectorStore/ })
          // we need the spanResourceMatch, otherwise we'll match from the beforeEach

          const result = await vectorstore.similaritySearchWithScore(
            'The powerhouse of the cell is the mitochondria', 2
          )
          assert.ok(result)

          await checkTraces
        })
      })
    })
  })
})
