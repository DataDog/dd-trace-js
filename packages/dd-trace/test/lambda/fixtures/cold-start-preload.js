'use strict'

// The shim requests capture before initializing the tracer or loading customer code.
require('../../../src/lambda/cold-start').initialize()
