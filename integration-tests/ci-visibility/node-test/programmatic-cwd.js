'use strict'

const { run } = require('node:test')

const [,, isolation, ...files] = process.argv

run({ cwd: __dirname, files, isolation })
  .on('test:fail', () => { process.exitCode = 1 })
  .resume()
