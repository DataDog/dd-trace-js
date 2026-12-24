import { build } from 'bun'
import ddTracePlugin from 'dd-trace/bun/plugin'

const mode = process.argv[2]
await build({
  entrypoints: ['./bundling/app.mjs'],
  target: 'bun',
  minify: mode === 'executable' ? { identifiers: true } : mode === 'aot',
  plugins: [ddTracePlugin()],
  ...(mode === 'bundle' ? { outdir: './dist' } : { compile: { aot: mode === 'aot', outfile: `./${mode}` } }),
})
