import { sum } from './sum'

// Vitest runs previously failed files first and then the largest ones, so this suite must stay larger than
// tia-collection-failure-second.mjs. Both share the worker process, but only this one covers sum.mjs.
throw new Error(`collection failure ${sum(1, 2)}`)
