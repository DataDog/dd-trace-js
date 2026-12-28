'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')
require('../../setup/mocha')

const { parseBudget } = require('../../../src/debugger/devtools_client/budget')

const HOUR_NS = 3_600_000_000_000
const DAY_NS = 24 * HOUR_NS

describe('budget', function () {
  describe('parseBudget', function () {
    for (const [description, budget, expected] of /** @type {const} */ ([
      ['no budget', undefined, { limit: 10_000, unit: 'HOUR', windowNs: HOUR_NS }],
      ['a null budget', null, { limit: 10_000, unit: 'HOUR', windowNs: HOUR_NS }],
      ['an empty budget', {}, { limit: 10_000, unit: 'HOUR', windowNs: HOUR_NS }],
      ['a budget with only a limit', { limit: 42 }, { limit: 42, unit: 'HOUR', windowNs: HOUR_NS }],
      ['a budget with only a unit', { unit: 'DAY' }, { limit: 10_000, unit: 'DAY', windowNs: DAY_NS }],
      [
        'a budget with null attributes',
        { limit: null, unit: null },
        { limit: 10_000, unit: 'HOUR', windowNs: HOUR_NS },
      ],
      ['an hourly budget', { limit: 5, unit: 'HOUR' }, { limit: 5, unit: 'HOUR', windowNs: HOUR_NS }],
      ['a daily budget', { limit: 500, unit: 'DAY' }, { limit: 500, unit: 'DAY', windowNs: DAY_NS }],
      ['a total budget', { limit: 100, unit: 'TOTAL' }, { limit: 100, unit: 'TOTAL', windowNs: 0 }],
      ['the lowest limit', { limit: 1 }, { limit: 1, unit: 'HOUR', windowNs: HOUR_NS }],
      [
        'the highest limit',
        { limit: Number.MAX_SAFE_INTEGER },
        { limit: Number.MAX_SAFE_INTEGER, unit: 'HOUR', windowNs: HOUR_NS },
      ],
    ])) {
      it(`should accept ${description}`, function () {
        assert.deepStrictEqual(parseBudget({ id: 'probe-1', version: 2, budget }), expected)
      })
    }

    for (const [description, budget, message] of /** @type {const} */ ([
      ['a limit of 0', { limit: 0 }, 'Invalid budget limit 0: it must be an integer above 0'],
      ['a negative limit', { limit: -1 }, 'Invalid budget limit -1: it must be an integer above 0'],
      ['a fractional limit', { limit: 1.5 }, 'Invalid budget limit 1.5: it must be an integer above 0'],
      [
        'a limit above the highest safe integer',
        { limit: Number.MAX_SAFE_INTEGER + 1 },
        'Invalid budget limit 9007199254740992: it must be an integer above 0',
      ],
      ['a limit that is a string', { limit: '10' }, 'Invalid budget limit "10": it must be an integer above 0'],
      ['an unknown unit', { limit: 5, unit: 'MINUTE' }, 'Invalid budget unit "MINUTE": it must be HOUR, DAY or TOTAL'],
      ['a lowercase unit', { unit: 'hour' }, 'Invalid budget unit "hour": it must be HOUR, DAY or TOTAL'],
      ['a unit that is not a string', { unit: 1 }, 'Invalid budget unit 1: it must be HOUR, DAY or TOTAL'],
      ['a budget that is not an object', '10000/h', 'Invalid budget "10000/h": it must be an object'],
      ['a budget that is an array', [10_000, 'HOUR'], 'Invalid budget [10000,"HOUR"]: it must be an object'],
    ])) {
      it(`should reject ${description}`, function () {
        assert.throws(() => parseBudget({ id: 'probe-1', version: 2, budget }), {
          name: 'Error',
          message: `${message} (probe: probe-1, version: 2)`,
          reason: 'invalid_budget',
        })
      })
    }
  })
})
