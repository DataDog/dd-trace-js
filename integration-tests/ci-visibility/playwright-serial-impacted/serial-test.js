'use strict'

const { test, expect } = require('@playwright/test')

let initialized = false

test.describe.serial('serial', () => {
  test('prerequisite', () => { initialized = true })
  test.describe('nested', () => {
    test('dependent', () => {
      expect(initialized).toBe(true)
    })
  })
})

test('independent', () => {
  expect(1 + 1).toBe(2)
})
