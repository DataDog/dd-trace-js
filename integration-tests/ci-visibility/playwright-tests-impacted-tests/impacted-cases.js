'use strict'

const { test, expect } = require('@playwright/test')

test.describe('impacted test', () => {
  test('should be impacted', () => {
    expect(1 + 1).toBe(2)
  })

  test('unchanged sibling', () => {
    expect(2 + 2).toBe(4)
  })
})
