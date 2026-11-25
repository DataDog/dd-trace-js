import { defineConfig } from 'rolldown'

import { datadogRolldown } from 'dd-trace/rolldown.js'

const format = process.env.VITE_OUTPUT_FORMAT
const extension = format === 'es' ? 'mjs' : 'cjs'
// The platform is left unset: the plugin targets Node.js, which Rolldown only defaults to for CommonJS output.
const output = { dir: `dist-${format}`, format, entryFileNames: `[name].${extension}` }

export default defineConfig([
  {
    input: { server: '../plugin/server.mjs' },
    plugins: [datadogRolldown()],
    logLevel: 'warn',
    output,
  },
  {
    input: { globals: 'globals.mjs' },
    plugins: [datadogRolldown()],
    logLevel: 'warn',
    output,
  },
])
