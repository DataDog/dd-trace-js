'use strict'

const tracer = require('dd-trace').init()

const { logs } = require('@opentelemetry/api-logs')
const winston = require('winston')

const stdoutLogger = winston.createLogger({
  format: winston.format.json(),
  transports: [new winston.transports.Console()],
})
const otelLogger = logs.getLogger('otlp-logs-winston-test')

tracer.trace('otlp-logs-winston.request', () => {
  stdoutLogger.info('winston message')
  otelLogger.emit({ severityText: 'INFO', body: 'otel message' })
})
