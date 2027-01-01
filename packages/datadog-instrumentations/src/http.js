'use strict'

const { IS_CLOUDFLARE_WORKERS } = require('../../datadog-core/src/cloudflare-workers')

// The HTTP client of Cloudflare Workers calls the global `fetch`, whose own instrumentation creates the span.
if (!IS_CLOUDFLARE_WORKERS) require('./http/client')
require('./http/server')
