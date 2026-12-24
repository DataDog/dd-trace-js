import assert from 'node:assert/strict'

import { build } from 'bun'
import ddTracePlugin from 'dd-trace/bun/plugin'

for (const minify of [
  { identifiers: true, keepNames: false },
  { identifiers: true, keepNames: true },
  { whitespace: true, keepNames: false },
  { syntax: true },
]) {
  const options = {
    entrypoints: ['./bundling/app.mjs'],
    packages: 'external',
    target: 'bun',
    minify: { ...minify },
    plugins: [ddTracePlugin()],
  }
  await build(options)
  assert.deepStrictEqual(options.minify, minify)
}
