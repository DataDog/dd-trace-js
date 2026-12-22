'use strict'

const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const vm = require('node:vm')

const { describe, it } = require('mocha')

const { getRoute } = require('../src/route')

// React Router 7 calls `matchServerRoutes(manifest, dataRoutes, branches, pathname, basename)`.
const args = pathname => [{}, [], [], pathname, '/']

/**
 * @param {Array<{ route?: { path?: string } }>} matches
 * @param {string} requestPathname
 * @param {string} [matchedPathname]
 */
function routeFor (matches, requestPathname, matchedPathname = requestPathname) {
  return getRoute(matches, args(matchedPathname), requestPathname)
}

const root = { route: { path: '' } }
const index = { route: { index: true } }
const layout = { route: {} }
const user = { route: { path: 'users/:id' } }
const project = { route: { path: 'projects/:projectId' } }
const task = { route: { path: 'tasks/:taskId?' } }

describe('react-router route', () => {
  describe('getRoute', () => {
    it('joins the paths of the matched routes', () => {
      assert.strictEqual(routeFor([root, index], '/'), '/')
      assert.strictEqual(routeFor([root, user], '/users/7'), '/users/:id')
      assert.strictEqual(routeFor([root, layout, project, index], '/projects/p1'), '/projects/:projectId')
      assert.strictEqual(routeFor([root, layout, project, task], '/projects/p1/tasks'),
        '/projects/:projectId/tasks/:taskId?')
    })

    it('treats a path starting with a slash as absolute and collapses repeated slashes', () => {
      const docs = { route: { path: 'docs' } }
      const guide = { route: { path: '/guides/:slug' } }
      assert.strictEqual(routeFor([root, docs, guide], '/guides/intro'), '/guides/:slug')
      assert.strictEqual(routeFor([{ route: { path: '/' } }, { route: { path: 'docs/*' } }], '/docs/a/b'), '/docs/*')
    })

    it('returns the route of single fetch data requests', () => {
      assert.strictEqual(routeFor([root, user], '/users/7.data', '/users/7'), '/users/:id')
      assert.strictEqual(routeFor([root, index], '/_root.data', '/'), '/')
    })

    it('ignores a trailing slash on the request path', () => {
      assert.strictEqual(routeFor([root, user], '/users/7/', '/users/7'), '/users/:id')
    })

    it('returns the route of trailing slash aware requests', () => {
      assert.strictEqual(routeFor([root, user], '/users/7/', '/users/7/'), '/users/:id')
      assert.strictEqual(routeFor([root, user], '/users/7/_.data', '/users/7/'), '/users/:id')
    })

    it('returns undefined when React Router matched another path', () => {
      assert.strictEqual(routeFor([root, user], '/__manifest', '/users/7'), undefined)
      assert.strictEqual(routeFor([root, user], '/users/7', '/users/8'), undefined)
    })

    it('returns undefined without matches', () => {
      assert.strictEqual(getRoute(null, args('/users/7'), '/users/7'), undefined)
      assert.strictEqual(getRoute([], args('/users/7'), '/users/7'), undefined)
    })

    it('reads the matched pathname from the argument position of each React Router version', () => {
      assert.strictEqual(getRoute([root, user], [[], '/users/7'], '/users/7'), '/users/:id')
      assert.strictEqual(getRoute([root, user], [{}, [], '/users/7'], '/users/7'), '/users/:id')
    })
  })

  it('loads and runs without require() or Node.js globals', () => {
    const sandbox = { module: { exports: {} } }
    vm.runInNewContext(readFileSync(require.resolve('../src/route'), 'utf8'), sandbox)

    assert.strictEqual(sandbox.module.exports.getRoute([root, user], args('/users/7'), '/users/7'), '/users/:id')
  })
})
