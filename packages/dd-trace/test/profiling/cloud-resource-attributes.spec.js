'use strict'

const assert = require('node:assert/strict')

const { afterEach, beforeEach, describe, it } = require('mocha')

require('../setup/core')
const { getConfigFresh } = require('../helpers/config')
const { getCloudResourceAttributes } = require('../../src/profiling/cloud-resource-attributes')

describe('profiling cloud resource attributes', () => {
  const ENV_KEYS = [
    'CLOUD_RUN_EXECUTION',
    'CLOUD_RUN_JOB',
    'CLOUD_RUN_TASK_INDEX',
    'CONTAINER_APP_NAME',
    'DD_AZURE_RESOURCE_GROUP',
    'DD_AZURE_SUBSCRIPTION_ID',
    'FUNCTION_TARGET',
    'FUNCTIONS_EXTENSION_VERSION',
    'FUNCTIONS_WORKER_RUNTIME',
    'K_SERVICE',
    'WEBSITE_OWNER_NAME',
    'WEBSITE_SITE_NAME',
  ]
  let initialEnv

  beforeEach(() => {
    initialEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]))
    for (const key of ENV_KEYS) delete process.env[key]
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (initialEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = initialEnv[key]
      }
    }
  })

  const config = { DD_AZURE_SUBSCRIPTION_ID: 'subscription', DD_AZURE_RESOURCE_GROUP: 'group' }

  it('has none outside a managed cloud platform', () => {
    assert.deepStrictEqual(getCloudResourceAttributes(config), {})
  })

  for (const functionTarget of [undefined, 'handler']) {
    it(`has the platform of a Cloud Run ${functionTarget ? 'function' : 'service'}`, () => {
      process.env.K_SERVICE = 'my-service'
      if (functionTarget) process.env.FUNCTION_TARGET = functionTarget
      assert.deepStrictEqual(getCloudResourceAttributes(config), {
        'cloud.provider': 'gcp',
        'cloud.platform': 'gcp_cloud_run',
      })
    })
  }

  it('has the platform and execution of a Cloud Run job', () => {
    process.env.CLOUD_RUN_JOB = 'my-job'
    process.env.CLOUD_RUN_EXECUTION = 'my-job-abc12'
    process.env.CLOUD_RUN_TASK_INDEX = '3'
    assert.deepStrictEqual(getCloudResourceAttributes(config), {
      'cloud.provider': 'gcp',
      'cloud.platform': 'gcp_cloud_run',
      'gcp.cloud_run.job.execution': 'my-job-abc12',
      'gcp.cloud_run.job.task_index': 3,
    })
  })

  it('has the platform and resource ID of an Azure container app, as serverless-init makes it', () => {
    process.env.CONTAINER_APP_NAME = 'My-App'
    assert.deepStrictEqual(getCloudResourceAttributes(config), {
      'cloud.provider': 'azure',
      'cloud.platform': 'azure.container_apps',
      'cloud.resource_id':
        '/subscriptions/subscription/resourcegroups/group/providers/microsoft.app/containerapps/my-app',
      'cloud.account.id': 'subscription',
    })
  })

  it('has the resource ID of an Azure container app from the configured subscription and resource group', () => {
    process.env.CONTAINER_APP_NAME = 'my-app'
    process.env.DD_AZURE_SUBSCRIPTION_ID = 'subscription'
    process.env.DD_AZURE_RESOURCE_GROUP = 'group'
    assert.strictEqual(
      getCloudResourceAttributes(getConfigFresh())['cloud.resource_id'],
      '/subscriptions/subscription/resourcegroups/group/providers/microsoft.app/containerapps/my-app'
    )
  })

  it('has no resource ID of an Azure container app without its subscription and resource group', () => {
    process.env.CONTAINER_APP_NAME = 'my-app'
    assert.deepStrictEqual(getCloudResourceAttributes({ DD_AZURE_RESOURCE_GROUP: 'group' }), {
      'cloud.provider': 'azure',
      'cloud.platform': 'azure.container_apps',
    })
  })

  it('detects the platforms in the order serverless-init does', () => {
    process.env.K_SERVICE = 'my-service'
    process.env.CLOUD_RUN_JOB = 'my-job'
    process.env.CONTAINER_APP_NAME = 'my-app'
    assert.strictEqual(getCloudResourceAttributes(config)['cloud.platform'], 'gcp_cloud_run')
    assert.strictEqual(getCloudResourceAttributes(config)['gcp.cloud_run.job.execution'], undefined)
  })

  it('has the metadata of an Azure App Service app', () => {
    process.env.WEBSITE_SITE_NAME = 'my-site'
    process.env.WEBSITE_OWNER_NAME = 'subscription+group-regionwebspace'
    const attributes = getCloudResourceAttributes(config)
    assert.strictEqual(attributes['cloud.platform'], 'azure.app_service')
    assert.strictEqual(
      attributes['cloud.resource_id'],
      '/subscriptions/subscription/resourcegroups/group/providers/microsoft.web/sites/my-site'
    )
  })
})
