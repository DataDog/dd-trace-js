'use strict'

const { http, HttpResponse } = require('msw')
const { setupServer } = require('msw/node')

// A strict suite fails every request that its handlers do not mock.
setupServer(http.all('*', () => HttpResponse.error())).listen({ onUnhandledRequest: 'error' })
