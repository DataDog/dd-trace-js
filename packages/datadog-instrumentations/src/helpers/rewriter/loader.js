'use strict'

const Module = require('module')
const shimmer = require('../../../../datadog-shimmer')
const { rewrite } = require('./')

// Bun's CommonJS loader never calls `Module.prototype._compile`; rewriting there is owned by the Bun onLoad plugin.
if (process.versions.bun === undefined) {
  shimmer.wrap(Module.prototype, '_compile', compile => function (content, filename, format) {
    return compile.call(this, rewrite(content, filename, format), filename, format)
  })
}
