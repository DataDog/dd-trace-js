import { httpServerHandler } from 'cloudflare:node'
import { withDatadog } from 'dd-trace/cloudflare'
import express from 'express'

const app = express()

app.use(function middleware (request, response, next) {
  next()
})

app.get('/users/:id', async (request, response) => {
  const user = await fetch(`${process.env.UPSTREAM_URL}/users/${request.params.id}`)
  response.json(await user.json())
})

app.listen(3000)

export default withDatadog(httpServerHandler({ port: 3000 }))
