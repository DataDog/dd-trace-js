import inspector from 'node:inspector'

// Vitest runs previously failed files first and then the largest ones, so this suite must stay larger than
// tia-collection-failure-second.mjs. Both share the worker process, but each one gets its own VM context.
const { disconnect } = inspector.Session.prototype
process.disconnectedInspectorSessions = 0
inspector.Session.prototype.disconnect = function () {
  process.disconnectedInspectorSessions++
  return disconnect.apply(this, arguments)
}

throw new Error('collection failure')
