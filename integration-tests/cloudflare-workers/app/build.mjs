import datadog from 'dd-trace/esbuild.js'
import { build } from 'esbuild'

await build({
  bundle: true,
  conditions: ['workerd', 'worker', 'browser'],
  define: { 'process.env.NODE_ENV': '"production"' },
  entryPoints: ['hono.mjs', 'express.mjs'],
  format: 'esm',
  outdir: 'dist',
  plugins: [datadog],
})
