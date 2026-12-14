'use strict'

module.exports = [
  {
    module: {
      name: 'router',
      versionRange: '>=2 <2.3',
      filePath: /^lib\/layer\.js$/,
      sourceMatch: 'this.path = match.path',
    },
    astQuery: 'Program',
    transform: 'captureRouterLayerMatch',
    channelName: 'layerMatch',
  },
  {
    module: {
      name: 'router',
      versionRange: '>=2 <2.3',
      filePath: /^index\.js$/,
      sourceMatch: 'const layerPath = layer.path',
    },
    astQuery: 'Program',
    transform: 'carryRouterLayerMatch',
    channelName: 'layerMatch',
  },
]
