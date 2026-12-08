'use strict'

module.exports = ['dist/cjs/consumer.js', 'dist/esm/consumer.js'].map(filePath => ({
  module: { name: 'sqs-consumer', versionRange: '^15.0.5', filePath },
  // DSM only needs the store when the handler starts.
  functionQuery: { kind: 'Sync', className: 'Consumer', methodName: 'executeHandler' },
  channelName: 'execute-handler',
}))
