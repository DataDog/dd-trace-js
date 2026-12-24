import assert from 'node:assert/strict'

import { build } from 'bun'
import ddTracePlugin from 'dd-trace/bun/plugin'

let loaded = false
await build({
  entrypoints: ['./bundling/excluded-app.mjs'],
  target: 'bun',
  outdir: './excluded',
  plugins: [
    ddTracePlugin(),
    {
      name: 'custom-hono',
      setup (builder) {
        builder.onLoad({ filter: /hono[/\\]dist[/\\]hono\.js$/ }, () => {
          loaded = true
          return { contents: 'export class Hono { constructor () { throw new Error("app error") } }', loader: 'js' }
        })
      },
    },
  ],
})
assert.ok(loaded)
await assert.rejects(import('../excluded/excluded-app.js'), { message: 'app error' })
