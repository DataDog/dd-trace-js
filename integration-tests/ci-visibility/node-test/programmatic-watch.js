'use strict'

const path = require('node:path')
const { run } = require('node:test')

const controller = new AbortController()

run({ files: [path.join(__dirname, 'passing.js')], watch: true, signal: controller.signal })
  .once('test:watch:drained', () => {
    // Node.js 18 emits it before the file finishes, and stopping then would cancel it.
    setTimeout(() => controller.abort(), 500)
  })
  .resume()
