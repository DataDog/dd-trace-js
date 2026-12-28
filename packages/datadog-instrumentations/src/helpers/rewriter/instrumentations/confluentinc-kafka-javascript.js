'use strict'

module.exports = [
  {
    module: {
      name: '@confluentinc/kafka-javascript',
      versionRange: '>=1.0.0',
      filePath: 'lib/kafkajs/_consumer.js',
    },
    functionQuery: {
      className: 'Consumer',
      privateMethodName: 'runInternal',
      kind: 'Sync',
    },
    channelName: 'runInternal',
  },
]
