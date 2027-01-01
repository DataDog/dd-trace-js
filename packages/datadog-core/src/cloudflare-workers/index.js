'use strict'

module.exports = {
  // The check Cloudflare documents. `process.version` holds the Node.js release Workers are compatible with.
  // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Undefined where it isn't supported.
  IS_CLOUDFLARE_WORKERS: globalThis.navigator?.userAgent === 'Cloudflare-Workers',
}
