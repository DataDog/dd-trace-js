'use strict'

const path = require('node:path')
const { run } = require('node:test')

run({ files: [path.join(__dirname, 'passing.js')] })
  .on('test:fail', () => { process.exitCode = 1 })
  .resume()
