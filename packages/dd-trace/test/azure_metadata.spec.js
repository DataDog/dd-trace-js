'use strict'

const assert = require('node:assert/strict')
const os = require('node:os')

const { describe, it, afterEach } = require('mocha')
const proxyquire = require('proxyquire')

require('./setup/core')
const {
  getAzureAppMetadata,
  getAzureResourceAttributesFromMetadata,
  getAzureTagsFromMetadata,
  getAzureFunctionMetadata,
} = proxyquire('../src/azure_metadata', {
  './config': () => {
    const loadConfig = proxyquire.noPreserveCache()
    const createConfig = loadConfig('../src/config', {})
    return createConfig()
  },
})

describe('Azure metadata', () => {
  const AZURE_ENV_KEYS = [
    'COMPUTERNAME',
    'DD_AZURE_RESOURCE_GROUP',
    'FUNCTIONS_EXTENSION_VERSION',
    'FUNCTIONS_WORKER_RUNTIME',
    'FUNCTIONS_WORKER_RUNTIME_VERSION',
    'WEBSITE_INSTANCE_ID',
    'WEBSITE_OWNER_NAME',
    'WEBSITE_OS',
    'WEBSITE_RESOURCE_GROUP',
    'WEBSITE_SITE_NAME',
    'WEBSITE_SKU',
  ]

  const initialAzureEnv = Object.fromEntries(AZURE_ENV_KEYS.map(key => [key, process.env[key]]))

  afterEach(() => {
    for (const key of AZURE_ENV_KEYS) {
      const value = initialAzureEnv[key]
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  })

  describe('for apps is', () => {
    it('not provided without WEBSITE_SITE_NAME', () => {
      delete process.env.WEBSITE_SITE_NAME
      assert.strictEqual(getAzureAppMetadata(), undefined)
    })

    it('provided with WEBSITE_SITE_NAME', () => {
      delete process.env.COMPUTERNAME // actually defined on Windows
      process.env.WEBSITE_SITE_NAME = 'website_name'
      assert.deepStrictEqual(getAzureAppMetadata(), {
        operatingSystem: os.platform(), siteKind: 'app', siteName: 'website_name', siteType: 'app',
      })
    })
  })

  it('provided completely with minimum vars', () => {
    process.env.COMPUTERNAME = 'boaty_mcboatface'
    process.env.WEBSITE_SITE_NAME = 'website_name'
    process.env.WEBSITE_OWNER_NAME = 'subscription_id+resource_group-regionwebspace'
    process.env.WEBSITE_INSTANCE_ID = 'instance_id'
    const expected = {
      instanceID: 'instance_id',
      instanceName: 'boaty_mcboatface',
      operatingSystem: os.platform(),
      resourceGroup: 'resource_group',
      resourceID:
        '/subscriptions/subscription_id/resourcegroups/resource_group/providers/microsoft.web/sites/website_name',
      siteKind: 'app',
      siteName: 'website_name',
      siteType: 'app',
      subscriptionID: 'subscription_id',
    }
    assert.deepStrictEqual(getAzureAppMetadata(), expected)
  })

  it('provided completely with complete vars', () => {
    process.env.COMPUTERNAME = 'boaty_mcboatface'
    process.env.WEBSITE_SITE_NAME = 'website_name'
    process.env.WEBSITE_RESOURCE_GROUP = 'resource_group'
    process.env.WEBSITE_OWNER_NAME = 'subscription_id+foo-regionwebspace'
    process.env.WEBSITE_OS = 'windows'
    process.env.WEBSITE_INSTANCE_ID = 'instance_id'
    process.env.FUNCTIONS_EXTENSION_VERSION = '20'
    process.env.FUNCTIONS_WORKER_RUNTIME = 'node'
    process.env.FUNCTIONS_WORKER_RUNTIME_VERSION = '14'
    const expected = {
      functionRuntimeVersion: '20',
      instanceID: 'instance_id',
      instanceName: 'boaty_mcboatface',
      operatingSystem: 'windows',
      resourceGroup: 'resource_group',
      resourceID:
        '/subscriptions/subscription_id/resourcegroups/resource_group/providers/microsoft.web/sites/website_name',
      runtime: 'node',
      runtimeVersion: '14',
      siteKind: 'functionapp',
      siteName: 'website_name',
      siteType: 'function',
      subscriptionID: 'subscription_id',
    }
    assert.deepStrictEqual(getAzureAppMetadata(), expected)
  })

  it('tags are correctly generated from vars', () => {
    process.env.COMPUTERNAME = 'boaty_mcboatface'
    process.env.WEBSITE_SITE_NAME = 'website_name'
    process.env.WEBSITE_OWNER_NAME = 'subscription_id+resource_group-regionwebspace'
    process.env.WEBSITE_INSTANCE_ID = 'instance_id'
    const expected = {
      'aas.environment.instance_id': 'instance_id',
      'aas.environment.instance_name': 'boaty_mcboatface',
      'aas.environment.os': os.platform(),
      'aas.resource.group': 'resource_group',
      'aas.resource.id':
        '/subscriptions/subscription_id/resourcegroups/resource_group/providers/microsoft.web/sites/website_name',
      'aas.site.kind': 'app',
      'aas.site.name': 'website_name',
      'aas.site.type': 'app',
      'aas.subscription.id': 'subscription_id',
    }
    assert.deepStrictEqual(getAzureTagsFromMetadata(getAzureAppMetadata()), expected)
  })

  describe('resource attributes', () => {
    const resourceID =
      '/subscriptions/subscription_id/resourcegroups/resource_group/providers/microsoft.web/sites/website_name'

    it('are generated for apps', () => {
      process.env.COMPUTERNAME = 'boaty_mcboatface'
      process.env.WEBSITE_SITE_NAME = 'website_name'
      process.env.WEBSITE_OWNER_NAME = 'subscription_id+resource_group-regionwebspace'
      process.env.WEBSITE_INSTANCE_ID = 'instance_id'
      process.env.WEBSITE_OS = 'linux'
      assert.deepStrictEqual(getAzureResourceAttributesFromMetadata(getAzureAppMetadata()), {
        'cloud.provider': 'azure',
        'cloud.platform': 'azure.app_service',
        'cloud.resource_id': resourceID,
        'cloud.account.id': 'subscription_id',
        'os.type': 'linux',
        'service.instance.id': 'instance_id',
        'azure.app_service.instance.name': 'boaty_mcboatface',
      })
    })

    it('are generated for functions', () => {
      process.env.COMPUTERNAME = 'boaty_mcboatface'
      process.env.WEBSITE_SITE_NAME = 'website_name'
      process.env.WEBSITE_OWNER_NAME = 'subscription_id+resource_group-regionwebspace'
      process.env.WEBSITE_INSTANCE_ID = 'instance_id'
      process.env.WEBSITE_OS = 'windows'
      process.env.FUNCTIONS_EXTENSION_VERSION = '~4'
      process.env.FUNCTIONS_WORKER_RUNTIME = 'node'
      assert.deepStrictEqual(getAzureResourceAttributesFromMetadata(getAzureFunctionMetadata()), {
        'cloud.provider': 'azure',
        'cloud.platform': 'azure.functions',
        'cloud.resource_id': resourceID,
        'cloud.account.id': 'subscription_id',
        'os.type': 'windows',
        'faas.instance.id': 'instance_id',
        'azure.app_service.instance.name': 'boaty_mcboatface',
      })
    })

    it('have the semantic conventions\' name of Windows', () => {
      assert.strictEqual(getAzureResourceAttributesFromMetadata({ operatingSystem: 'win32' })['os.type'], 'windows')
    })

    it('are not generated without metadata', () => {
      assert.deepStrictEqual(getAzureResourceAttributesFromMetadata(undefined), {})
    })
  })

  it('uses DD_AZURE_RESOURCE_GROUP for Flex Consumption Azure Functions', () => {
    process.env.COMPUTERNAME = 'flex_function'
    process.env.WEBSITE_SITE_NAME = 'flex_function_app'
    process.env.WEBSITE_OWNER_NAME = 'subscription_id+flex-regionwebspace'
    process.env.WEBSITE_INSTANCE_ID = 'instance_id'
    process.env.WEBSITE_SKU = 'FlexConsumption'
    process.env.FUNCTIONS_EXTENSION_VERSION = '4'
    process.env.FUNCTIONS_WORKER_RUNTIME = 'node'
    process.env.DD_AZURE_RESOURCE_GROUP = 'flex_resource_group'
    const expected = {
      functionRuntimeVersion: '4',
      instanceID: 'instance_id',
      instanceName: 'flex_function',
      operatingSystem: os.platform(),
      resourceGroup: 'flex_resource_group',
      resourceID:
        '/subscriptions/subscription_id/resourcegroups/flex_resource_group' +
        '/providers/microsoft.web/sites/flex_function_app',
      runtime: 'node',
      siteKind: 'functionapp',
      siteName: 'flex_function_app',
      siteType: 'function',
      subscriptionID: 'subscription_id',
    }
    assert.deepStrictEqual(getAzureFunctionMetadata(), expected)
  })

  it('uses WEBSITE_RESOURCE_GROUP for non-Flex Consumption plans', () => {
    process.env.WEBSITE_SITE_NAME = 'regular_function_app'
    process.env.WEBSITE_RESOURCE_GROUP = 'regular_resource_group'
    process.env.WEBSITE_OWNER_NAME = 'subscription_id+extracted_group-regionwebspace'
    process.env.WEBSITE_SKU = 'Consumption'
    process.env.FUNCTIONS_EXTENSION_VERSION = '4'
    process.env.FUNCTIONS_WORKER_RUNTIME = 'node'
    process.env.DD_AZURE_RESOURCE_GROUP = 'should_not_use_this'
    const metadata = getAzureFunctionMetadata()
    assert.strictEqual(metadata.resourceGroup, 'regular_resource_group')
  })

  describe('resource group extraction from WEBSITE_OWNER_NAME', () => {
    /** @param {string} ownerName */
    function resourceGroupFor (ownerName) {
      process.env.WEBSITE_SITE_NAME = 'site'
      process.env.WEBSITE_OWNER_NAME = ownerName
      return getAzureAppMetadata().resourceGroup
    }

    it('strips the -Linux suffix before splitting on the last dash', () => {
      assert.strictEqual(resourceGroupFor('sub+rg-regionwebspace-Linux'), 'rg')
    })

    it('preserves dashes inside the resource group', () => {
      assert.strictEqual(resourceGroupFor('sub+with-dashes-regionwebspace'), 'with-dashes')
    })

    it('extracts from the shortest accepted form', () => {
      assert.strictEqual(resourceGroupFor('a+b-cwebspace'), 'b')
    })

    it('returns undefined when WEBSITE_OWNER_NAME has no plus separator', () => {
      // Suffix is otherwise valid; pins the early `plusIdx === -1` guard.
      assert.strictEqual(resourceGroupFor('rg-regionwebspace'), undefined)
    })

    it('returns undefined when WEBSITE_OWNER_NAME does not end in webspace', () => {
      // Length is chosen so removing the `webspace` guard would otherwise return `'rg'`.
      assert.strictEqual(resourceGroupFor('sub+rg-something-region'), undefined)
    })

    it('returns undefined when no dash precedes the region marker', () => {
      assert.strictEqual(resourceGroupFor('sub+regionwebspace'), undefined)
    })
  })
})
