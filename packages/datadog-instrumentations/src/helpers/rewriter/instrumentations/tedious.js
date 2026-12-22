'use strict'

module.exports = [{
  module: {
    name: 'tedious',
    versionRange: '>=1.0.0',
    filePath: 'lib/connection.js',
  },
  astQuery: 'Program',
  transform: 'traceTediousRequest',
  channelName: 'request',
}]
