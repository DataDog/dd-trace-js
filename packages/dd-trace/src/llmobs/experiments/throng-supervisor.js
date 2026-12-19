'use strict'

const { spawn } = require('node:child_process')

// The host starts this supervisor as the leader of a dedicated POSIX group.
// Its IPC pipe closes even on SIGKILL, without touching application signal handlers.
function stop () {
  process.kill(-process.pid, 'SIGKILL')
}

if (require.main === module && process.connected) {
  process.once('disconnect', stop)
  process.once('message', ({ nodeOptions }) => {
    const env = nodeOptions === undefined
      ? undefined
      : { ...require('../../config/helper').getEnvironmentVariables(), NODE_OPTIONS: nodeOptions }
    const [binary, ...args] = process.argv.slice(2)
    const command = spawn(binary, args, { env, stdio: ['inherit', 'pipe', 'ignore'] })
    process.stdout.once('error', stop)
    command.once('error', stop)
    // Keep supervising tools that inherit stdout even if the CLI itself exits.
    command.stdout.pipe(process.stdout, { end: false })
    command.once('close', code => {
      if (code !== 0) return stop()
      // Flush the full response and success marker before the live group
      // leader terminates itself and any helpers with redirected output.
      process.stdout.end(() => process.send('complete', stop))
    })
  })
}
