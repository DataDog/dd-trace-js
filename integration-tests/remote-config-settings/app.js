'use strict'

// @ts-expect-error This code is running in a sandbox where dd-trace is available
const tracer = require('dd-trace')

tracer.init({ flushInterval: 1 })

const express = require('express')
const winston = require('winston')

let lastRecord
const captureRecord = winston.format((info) => {
  lastRecord = info
  return info
})
const logger = winston.createLogger({
  format: winston.format.combine(
    captureRecord(),
    winston.format.json()
  ),
  transports: [new winston.transports.Console({ silent: true })],
})

const app = express()

app.get('/hello', (req, res) => {
  res.json({ message: 'hello' })
})

app.get('/log', (req, res) => {
  logger.info('hello')
  res.json({ injected: Boolean(lastRecord?.dd?.trace_id) })
})

const server = app.listen(0, () => {
  process.send?.({ port: (/** @type {import('net').AddressInfo} */ (server.address())).port })
})
