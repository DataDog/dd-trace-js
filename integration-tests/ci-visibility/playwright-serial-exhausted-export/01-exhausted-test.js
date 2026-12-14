'use strict'

const { test, expect } = require('@playwright/test')

test.describe.serial('exhausted serial', () => {
  test('exhausted serial test', () => {
    expect(true).toBe(false)
  })

  test('never started later sibling', () => {})
})
