'use strict'

const assert = require('node:assert/strict')

const { afterEach, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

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

  it('treats empty Cloud Run job variables as unset, but keeps the first task index', () => {
    process.env.CLOUD_RUN_JOB = 'my-job'
    process.env.CLOUD_RUN_EXECUTION = ''
    process.env.CLOUD_RUN_TASK_INDEX = '0'
    assert.deepStrictEqual(getCloudResourceAttributes(config), {
      'cloud.provider': 'gcp',
      'cloud.platform': 'gcp_cloud_run',
      'gcp.cloud_run.job.task_index': 0,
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

  it('treats an empty Azure configuration of a container app as unset', () => {
    process.env.CONTAINER_APP_NAME = 'my-app'
    assert.deepStrictEqual(
      getCloudResourceAttributes({ DD_AZURE_SUBSCRIPTION_ID: '', DD_AZURE_RESOURCE_GROUP: '' }),
      { 'cloud.provider': 'azure', 'cloud.platform': 'azure.container_apps' }
    )
  })

  it('has no resource ID of an Azure container app without its subscription and resource group', () => {
    process.env.CONTAINER_APP_NAME = 'my-app'
    assert.deepStrictEqual(getCloudResourceAttributes({ DD_AZURE_RESOURCE_GROUP: 'group' }), {
      'cloud.provider': 'azure',
      'cloud.platform': 'azure.container_apps',
    })
  })

  describe('without the Azure configuration of a container app', () => {
    let getAttributes
    let warn

    beforeEach(() => {
      warn = sinon.stub()
      // A fresh module, whose warning hasn't been logged yet
      getAttributes = proxyquire('../../src/profiling/cloud-resource-attributes', {
        '../log': { warn },
      }).getCloudResourceAttributes
      process.env.CONTAINER_APP_NAME = 'my-app'
    })

    it('warns once that profiles have no resource ID', () => {
      getAttributes({ DD_AZURE_SUBSCRIPTION_ID: 'subscription' })
      getAttributes({})
      sinon.assert.calledOnce(warn)
      sinon.assert.calledWith(warn, sinon.match(/no resource ID/), 'DD_AZURE_SUBSCRIPTION_ID', 'DD_AZURE_RESOURCE_GROUP')
    })

    it('does not warn with it', () => {
      getAttributes(config)
      sinon.assert.notCalled(warn)
    })

    it('does not warn on other platforms', () => {
      delete process.env.CONTAINER_APP_NAME
      process.env.K_SERVICE = 'my-service'
      getAttributes({})
      sinon.assert.notCalled(warn)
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
