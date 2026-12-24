'use strict'

const { test } = require('node:test')
const v8 = require('node:v8')

const { sum } = require('./lib/sum')

sum(1, 2)
v8.takeCoverage()

test('takes coverage', () => {})
