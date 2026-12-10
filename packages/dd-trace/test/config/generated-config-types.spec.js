'use strict'

const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')

const { describe, it } = require('mocha')

const {
  generateConfigTypes,
  OUTPUT_PATH,
} = require('../../../../scripts/generate-config-types')

describe('generated config types', () => {
  it('should stay in sync with supported-configurations.json', () => {
    const generatedTypes = generateConfigTypes()

    assert.strictEqual(
      readFileSync(OUTPUT_PATH, 'utf8').replaceAll('\r\n', '\n'),
      generatedTypes
    )
    assert.match(generatedTypes, /agent: \{[\s\S]*?DD_TRACE_AGENT_URL: URL;/)
    assert.match(generatedTypes, /interface GeneratedEnvVarConfig \{[\s\S]*?DD_TRACE_AGENT_URL: string;/)
  })
})
