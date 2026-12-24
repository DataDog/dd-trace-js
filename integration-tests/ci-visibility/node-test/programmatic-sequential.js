'use strict'

const { once } = require('node:events')
const path = require('node:path')
const { run } = require('node:test')

const cwd = path.join(__dirname, 'lib')

async function main () {
  for (const file of ['../passing.js', '../declared-by-helper.js']) {
    await once(run({ cwd, files: [file], isolation: 'none' }).resume(), 'end')
  }
}

main()
