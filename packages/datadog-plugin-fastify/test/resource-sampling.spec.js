'use strict'

const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { promisify } = require('node:util')

const { afterEach, beforeEach, describe, it } = require('mocha')
const semver = require('semver')

const agent = require('../../dd-trace/test/plugins/agent')
const httpRequest = require('../../dd-trace/test/setup/helpers/http-client')
const { withVersions } = require('../../dd-trace/test/setup/mocha')

describe('Fastify resource sampling', () => {
  withVersions('fastify', 'fastify', (version, _name, resolvedVersion) => {
    let app
    let inner
    let fastify
    let tracer

    beforeEach(async () => {
      tracer = await agent.load(['fastify', 'find-my-way', 'http'], [{}, {}, { client: false }], {
        sampleRate: 0,
        rateLimit: -1,
        samplingRules: [
          { resource: 'GET /items/:id', sampleRate: 1 },
          { resource: /^GET \/\*$/, sampleRate: 1 },
        ],
      })
      fastify = require('../../../versions/fastify@' + version).get()
      app = fastify()
    })

    afterEach(async () => {
      await Promise.all([app?.close(), inner?.close()])
      inner = undefined
      await agent.close()
    })

    async function listenOnLoopback () {
      const listen = promisify(app.listen.bind(app))
      await listen({ host: '127.0.0.1', port: 0 })
      const { port } = app.server.address()
      return `http://127.0.0.1:${port}/items/42`
    }

    function getFindMyWay () {
      const { getPath } = require('../../../versions/fastify@' + version)
      const fromFastify = createRequire(getPath('fastify'))
      return fromFastify('find-my-way')
    }

    it('matches the selected resource before onRequest propagates', async () => {
      const carrier = {}
      app.addHook('onRequest', (req, reply, done) => {
        tracer.trace('outbound', span => tracer.inject(span, 'http_headers', carrier))
        done()
      })
      app.get('/items/:id', (req, reply) => reply.send({ priority: carrier['x-datadog-sampling-priority'] }))

      const url = await listenOnLoopback()
      const { data } = await httpRequest.get(url)
      assert.deepStrictEqual(data, { priority: '2' })

      tracer.use('http', { client: false, server: false })
      const untraced = await httpRequest.get(url)
      assert.deepStrictEqual(untraced.data, { priority: '-1' })
    })

    for (const stage of ['rewriteUrl', 'deriveConstraint', 'find-my-way lookup']) {
      it('defers sampling during delegated ' + stage, async function () {
        if (semver.lt(resolvedVersion, '4.0.0')) this.skip()

        const carrier = {}
        const propagate = () => tracer.trace('outbound', span => tracer.inject(span, 'http_headers', carrier))
        function rewriteUrl (req) {
          propagate()
          return req.url
        }
        const constraint = {
          name: 'tenant',
          storage: () => new Map(),
          deriveConstraint () {
            propagate()
            return 'tenant'
          },
        }
        const route = { constraints: { tenant: 'tenant' } }
        const response = () => ({ priority: carrier['x-datadog-sampling-priority'] })
        const lookupContext = () => {}
        let router
        if (stage === 'find-my-way lookup') {
          const createRouter = getFindMyWay()
          router = createRouter({ constraints: { tenant: constraint } })
          router.on('GET', '/items/:id', route, function (req, res) {
            if (router.lookup.length === 3) assert.strictEqual(this, lookupContext)
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify(response()))
          })
        } else {
          inner = fastify(stage === 'rewriteUrl' ? { rewriteUrl } : {})
          if (stage === 'deriveConstraint') inner.addConstraintStrategy(constraint)
          inner.get('/items/:id', stage === 'deriveConstraint' ? route : {}, (req, reply) => reply.send(response()))
          await inner.ready()
        }
        app.get('/*', (req, reply) => {
          reply.hijack()
          if (!router) return inner.routing(req.raw, reply.raw)
          const done = error => {
            if (error) reply.raw.destroy(error)
          }
          if (req.url.endsWith('?context')) return router.lookup(req.raw, reply.raw, done)
          if (req.url.endsWith('?callback')) return router.lookup(req.raw, reply.raw, undefined, done)
          const context = router.lookup.length === 3 ? lookupContext : undefined
          return router.lookup(req.raw, reply.raw, context)
        })

        const url = await listenOnLoopback()
        async function assertRejected (suffix = '') {
          const { data } = await httpRequest.get(url + suffix)
          assert.deepStrictEqual(data, { priority: '-1' })
        }
        await assertRejected()
        if (typeof router?.compile === 'function') {
          router.compile()
          await assertRejected()
          await assertRejected('?context')
          await assertRejected('?callback')
        }

        tracer.use('http', { client: false, server: false })
        await assertRejected()
        tracer.use('find-my-way', { enabled: false })
        await assertRejected()
      })
    }

    it('restores the selected outer route after a delegated miss', async function () {
      if (semver.lt(resolvedVersion, '4.0.0')) this.skip()

      const createRouter = getFindMyWay()
      const router = createRouter({ defaultRoute: () => false })
      app.get('/*', (req, reply) => {
        function respond (error, result) {
          assert.ifError(error)
          assert.strictEqual(result, false)
          const carrier = {}
          tracer.trace('outbound', span => tracer.inject(span, 'http_headers', carrier))
          reply.send({ priority: carrier['x-datadog-sampling-priority'] })
        }
        if (req.url.endsWith('?callback')) return router.lookup(req.raw, reply.raw, respond)
        respond(undefined, router.lookup(req.raw, reply.raw))
      })

      const url = await listenOnLoopback()
      const { data } = await httpRequest.get(url)
      assert.deepStrictEqual(data, { priority: '2' })
      if (typeof router.compile === 'function') {
        router.compile()
        const { data } = await httpRequest.get(url + '?callback')
        assert.deepStrictEqual(data, { priority: '2' })
      }
    })
  })
})
