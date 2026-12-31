'use strict'

const annotations = require('dd-trace/ci/test-annotations')

const annotate = annotations[process.env.EXCLUSIONS_ANNOTATION]

describe('released', () => {
  test('failure', annotate(() => {
    throw new Error('annotated failure')
  }))

  test.skip('skipped', annotate(() => {}))
})
