'use strict'

const path = require('node:path')
const { run } = require('node:test')

const [,, isolation] = process.argv

run({ files: [path.join(__dirname, 'completions.js')], isolation })
  .on('test:complete', ({ name, details, todo }) => {
    // eslint-disable-next-line no-console
    console.log(`completed ${name}: ${details.passed ? 'pass' : todo === undefined ? 'fail' : 'todo'}`)
  })
  .resume()
