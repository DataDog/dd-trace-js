import { defineConfig } from 'rolldown'

import { datadogRolldown } from 'dd-trace/rolldown.js'

const format = process.env.VITE_OUTPUT_FORMAT
const extension = format === 'es' ? 'mjs' : 'cjs'

export default defineConfig({
  input: '../plugin/server.mjs',
  plugins: [datadogRolldown()],
  logLevel: 'warn',
  output: { dir: `dist-${format}`, format, entryFileNames: `[name].${extension}` },
})
