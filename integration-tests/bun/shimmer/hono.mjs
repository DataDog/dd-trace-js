import assert from 'node:assert/strict'

import { serve } from '@hono/node-server'
import { Hono } from 'hono'

import { finish, request } from './helpers.mjs'

const app = new Hono()
app.use((_context, next) => next())
app.get('/hono', context => context.text('hono'))

assert.strictEqual(await request(serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch }), '/hono'), 'hono')
finish()
