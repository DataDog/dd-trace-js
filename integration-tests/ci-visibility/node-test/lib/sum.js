'use strict'

function sum (a, b) {
  return a + b
}

function fail (value) {
  const local = value
  throw new Error(`failed with ${local}`)
}

module.exports = { fail, sum }
