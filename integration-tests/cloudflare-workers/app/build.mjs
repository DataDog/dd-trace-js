import datadog from 'dd-trace/esbuild.js'
import { build } from 'esbuild'

await build({
  bundle: true,
  conditions: ['workerd', 'worker', 'browser'],
  entryPoints: ['hono.mjs', 'express.mjs'],
  format: 'esm',
  outdir: 'dist',
  platform: 'node',
  plugins: [datadog],
})
