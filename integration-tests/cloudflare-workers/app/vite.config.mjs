import { cloudflare } from '@cloudflare/vite-plugin'
import { datadogVite } from 'dd-trace/vite.js'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [cloudflare(), datadogVite()],
})
