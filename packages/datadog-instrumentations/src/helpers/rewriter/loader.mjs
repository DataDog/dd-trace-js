import * as Module from 'module'

const require = Module.createRequire(import.meta.url)
const rewriteLoadResult = require('./load-result.js')

async function load (url, context, nextLoad) {
  const result = await nextLoad(url, context)

  return rewriteLoadResult(result, url, context)
}

function loadSync (url, context, nextLoad) {
  const result = nextLoad(url, context)

  return rewriteLoadResult(result, url, context)
}

export { load, loadSync }
