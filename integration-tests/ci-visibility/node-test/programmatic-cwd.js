'use strict'

const { run } = require('node:test')

run({ cwd: __dirname, files: ['passing.js'], isolation: process.argv[2] })
  .on('test:fail', () => { process.exitCode = 1 })
  .resume()
