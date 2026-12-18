'use strict'

const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')

const { describe, it } = require('mocha')
const proxyquire = require('proxyquire')

const {
  generateConfigTypes,
  OUTPUT_PATH,
  SUPPORTED_CONFIGURATIONS_PATH,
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

  it('requires a namespace for a programmatic or internal name in the registry', () => {
    for (const names of [{ configurationNames: ['example'] }, { internalPropertyName: 'example' }]) {
      const { generateConfigTypes } = proxyquire('../../../../scripts/generate-config-types', {
        'node:fs': {
          /**
           * @param {string} path
           * @param {'utf8'} encoding
           */
          readFileSync (path, encoding) {
            if (path !== SUPPORTED_CONFIGURATIONS_PATH) return readFileSync(path, encoding)
            const registry = JSON.parse(readFileSync(path, encoding))
            registry.supportedConfigurations.DD_EXAMPLE = [{ ...names, type: 'boolean', default: 'false' }]
            return JSON.stringify(registry)
          },
        },
      })

      assert.throws(generateConfigTypes, {
        message: 'DD_EXAMPLE requires a namespace when it defines a programmatic or internal name',
      })
    }
  })
})
