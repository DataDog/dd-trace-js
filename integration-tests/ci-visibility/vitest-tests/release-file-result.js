'use strict'

// Models a test event subscriber that releases the completed file result while tests are reported.
const { channel } = require('node:diagnostics_channel')

channel('ci:vitest:test:pass').subscribe(({ task, promises }) => {
  // Only the worker's suite-level report passes `promises`.
  if (promises && task.file?.result) {
    delete task.file.result
  }
})
