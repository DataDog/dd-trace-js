import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { finish, request } from './helpers.mjs'

const server = createServer((_req, res) => res.end('http')).listen(0, '127.0.0.1')
assert.strictEqual(await request(server, '/http'), 'http')
finish()
