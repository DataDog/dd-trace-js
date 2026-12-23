'use strict'

const { run } = require('node:test')

const [,, isolation, file = 'passing.js'] = process.argv

run({ cwd: __dirname, files: [file], isolation })
  .on('test:fail', () => { process.exitCode = 1 })
  .resume()
