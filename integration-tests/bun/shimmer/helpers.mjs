import tracer from 'dd-trace'

import { once } from 'node:events'

/**
 * @param {import('node:http').Server} server
 * @param {string} path
 */
export async function request (server, path) {
  try {
    if (!server.listening) await once(server, 'listening')
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address())
    const response = await fetch(`http://127.0.0.1:${port}${path}`)
    return await response.text()
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

export function finish () {
  // The marker is the last trace, so its arrival shows that the earlier ones were flushed.
  tracer.trace('bun.shimmer.fixture', () => {})
  // eslint-disable-next-line no-console
  console.log('ok')
}
