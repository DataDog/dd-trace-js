'use strict'

const { test, expect } = require('@playwright/test')

test('waits for exhausted serial trace', async () => {
  await expect.poll(async () => {
    const response = await fetch(process.env.TRACE_RECEIVED_URL)
    return (await response.json()).traceReceived
  }, { timeout: test.info().timeout }).toBe(true)
})
