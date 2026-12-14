'use strict'

const {
  getAzureAppMetadata,
  getAzureFunctionMetadata,
  getAzureResourceAttributesFromMetadata,
} = require('../azure_metadata')
const { getEnvironmentVariable } = require('../config/helper')
const log = require('../log')
const { getIsAzureFunction } = require('../serverless')

/**
 * @typedef {import('../config/config-base')} TracerConfig
 * @typedef {Partial<Pick<TracerConfig, 'DD_AZURE_SUBSCRIPTION_ID' | 'DD_AZURE_RESOURCE_GROUP'>>} AzureConfig
 */

/**
 * The semantic-convention resource attributes of the managed cloud platform the process runs on, for OTLP profiles.
 * Without the Datadog Agent, they're how the backend recognizes these platforms: it turns them back into the tags
 * that serverless-init or the SDK's own uploads have, which billing reads. The platforms are detected as
 * serverless-init detects them, in the same order:
 * - Cloud Run services and functions (K_SERVICE), which serverless-init gives the "cloudrun" origin,
 * - Cloud Run jobs (CLOUD_RUN_JOB), "cloudrunjobs",
 * - Azure Container Apps (CONTAINER_APP_NAME), whose resource ID serverless-init makes from DD_AZURE_SUBSCRIPTION_ID
 *   and DD_AZURE_RESOURCE_GROUP,
 * - Azure App Service and Functions, as azure_metadata detects them.
 *
 * @param {AzureConfig} config
 * @returns {Record<string, unknown>}
 */
function getCloudResourceAttributes (config) {
  if (getEnvironmentVariable('K_SERVICE') !== undefined) {
    return { 'cloud.provider': 'gcp', 'cloud.platform': 'gcp_cloud_run' }
  }
  if (getEnvironmentVariable('CLOUD_RUN_JOB') !== undefined) {
    const taskIndex = Number.parseInt(getEnvironmentVariable('CLOUD_RUN_TASK_INDEX') ?? '', 10)
    return withoutUnset({
      'cloud.provider': 'gcp',
      'cloud.platform': 'gcp_cloud_run',
      'gcp.cloud_run.job.execution': getEnvironmentVariable('CLOUD_RUN_EXECUTION'),
      'gcp.cloud_run.job.task_index': Number.isNaN(taskIndex) ? undefined : taskIndex,
    })
  }
  const containerAppName = getEnvironmentVariable('CONTAINER_APP_NAME')
  if (containerAppName !== undefined) {
    const subscriptionId = config.DD_AZURE_SUBSCRIPTION_ID
    const resourceGroup = config.DD_AZURE_RESOURCE_GROUP
    if (!subscriptionId || !resourceGroup) {
      warnOfMissingContainerAppConfig()
    }
    return withoutUnset({
      'cloud.provider': 'azure',
      'cloud.platform': 'azure.container_apps',
      // As serverless-init makes the aca.resource.id tag
      'cloud.resource_id': subscriptionId && resourceGroup
        ? `/subscriptions/${subscriptionId}/resourcegroups/${resourceGroup}/providers/microsoft.app/containerapps/` +
          containerAppName.toLowerCase()
        : undefined,
      'cloud.account.id': subscriptionId,
    })
  }
  const azureMetadata = getIsAzureFunction() ? getAzureFunctionMetadata() : getAzureAppMetadata()
  return getAzureResourceAttributesFromMetadata(azureMetadata)
}

let warnedOfMissingContainerAppConfig = false

/**
 * Warns once that a container app's profiles can't have its resource ID. serverless-init requires the configuration,
 * but OTLP profiles can be sent without it.
 */
function warnOfMissingContainerAppConfig () {
  if (warnedOfMissingContainerAppConfig) return
  warnedOfMissingContainerAppConfig = true
  log.warn(
    'Set %s and %s as for serverless-init: without them, OTLP profiles have no resource ID for this container app.',
    'DD_AZURE_SUBSCRIPTION_ID',
    'DD_AZURE_RESOURCE_GROUP'
  )
}

/**
 * The attributes without unset ones: undefined, or an empty string, as from an empty environment variable.
 *
 * @template T
 * @param {Record<string, T | undefined>} attributes
 * @returns {Record<string, T>}
 */
function withoutUnset (attributes) {
  /** @type {Record<string, T>} */
  const result = {}
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined && value !== '') {
      result[key] = value
    }
  }
  return result
}

module.exports = { getCloudResourceAttributes }
