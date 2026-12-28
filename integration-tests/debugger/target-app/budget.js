'use strict'

// @ts-expect-error This code is running in a sandbox where dd-trace is available
require('dd-trace/init')
// @ts-expect-error This code is running in a sandbox where fastify is available
const Fastify = require('fastify')

const fastify = Fastify({ logger: { level: 'error' } })

fastify.get('/budget/:loops', function budgetHandler (request) {
  const loops = Number(request.params.loops)
  let sum = 0
  for (let iteration = 0; iteration < loops; iteration++) {
    sum += iteration // BREAKPOINT: /budget/150
  }
  return { sum }
})

fastify.listen({ port: process.env.APP_PORT || 0 }, (err) => {
  if (err) {
    fastify.log.error(err)
    process.exit(1)
  }
  process.send?.({ port: fastify.server.address().port })
})
