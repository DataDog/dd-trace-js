import { createServer } from 'vite'

// What `vite dev` runs.
const server = await createServer({ server: { host: '127.0.0.1', port: 0 } })
await server.listen()

process.send({ port: server.httpServer.address().port })
