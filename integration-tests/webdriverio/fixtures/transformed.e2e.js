'use strict'

const { runInThisContext } = require('node:vm')

function register () {
  it('selected option', () => {
    const actual = 1 + 2
    if (actual !== 3) throw new Error('unexpected selection')
  })
  it('changed option', () => {
    const actual = 1 + 2
    if (actual !== 3) throw new Error('unexpected change')
  })
}
describe('mouse use', () => {
  it('first sibling', () => {})
  it('second sibling', () => {})

  it('unrelated declaration', () => {})
})

// Like a transform without a source map, preserve the filename but move the two call
// sites to lines 15 (describe) and 19 (a different it) in the original file.
const transformed = runInThisContext(`(${register})`, { filename: __filename, lineOffset: 13 })
for (const variant of ['default', 'Preact', 'React']) describe(variant, transformed)
