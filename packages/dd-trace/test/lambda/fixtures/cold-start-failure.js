'use strict'

globalThis.lambdaColdStartClock.tick(20)
throw new Error('cold-start module failure')
