'use strict'

const { test, expect } = require('@playwright/test')

let ready = false

test.describe.serial('serial', () => {
  test('prerequisite', () => {
    ready = true
  })
  test.describe('nested', () => {
    test('dependent', () => {
      expect(ready).toBe(true)
    })
  })
})

test('independent', () => {
  expect(1 + 1).toBe(2)
})
