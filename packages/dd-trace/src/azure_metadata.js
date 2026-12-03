'use strict'

// Modeled after https://github.com/DataDog/libdatadog/blob/f3994857a59bb5679a65967138c5a3aec418a65f/ddcommon/src/azure_app_services.rs

const os = require('os')
const getConfig = require('./config')
const { getEnvironmentVariable } = require('./config/helper')
const { getIsAzureFunction } = require('./serverless')
const { getSegment } = require('./util')

function extractSubscriptionID (ownerName) {
  if (ownerName !== undefined) {
    const subId = getSegment(ownerName, '+', 0).trim()
    if (subId.length > 0) {
      return subId
    }
  }
}

function extractResourceGroup (ownerName) {
  // WEBSITE_OWNER_NAME format: `<sub-id>+<rg>-<region>webspace[-Linux]`. Region
  // names have no `-`; resource groups can. Plain string ops read more directly
  // than `/.+\+(.+)-.+webspace(-Linux)?/` and avoid the engine backtracking
  // through three `.+` quantifiers to land on the right `-`.
  if (typeof ownerName !== 'string') return
  const plusIdx = ownerName.indexOf('+')
  if (plusIdx === -1) return
  let rest = ownerName.slice(plusIdx + 1)
  if (rest.endsWith('-Linux')) rest = rest.slice(0, -'-Linux'.length)
  if (!rest.endsWith('webspace')) return
  rest = rest.slice(0, -'webspace'.length)
  const lastDash = rest.lastIndexOf('-')
  if (lastDash === -1) return
  return rest.slice(0, lastDash)
}

function buildResourceID (subscriptionID, siteName, resourceGroup) {
  if (subscriptionID === undefined || siteName === undefined || resourceGroup === undefined) {
    return
  }
  return `/subscriptions/${subscriptionID}/resourcegroups/${resourceGroup}/providers/microsoft.web/sites/${siteName}`
    .toLowerCase()
}

/**
 * @param {Record<string | symbol, unknown>} obj
 * @returns {Partial<Record<string | symbol, unknown>>}
 */
function trimObject (obj) {
  const cleanedObj = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      cleanedObj[key] = value
    }
  }
  return cleanedObj
}

function buildMetadata () {
  const COMPUTERNAME = getEnvironmentVariable('COMPUTERNAME')
  const FUNCTIONS_EXTENSION_VERSION = getEnvironmentVariable('FUNCTIONS_EXTENSION_VERSION')
  const FUNCTIONS_WORKER_RUNTIME = getEnvironmentVariable('FUNCTIONS_WORKER_RUNTIME')
  const FUNCTIONS_WORKER_RUNTIME_VERSION = getEnvironmentVariable('FUNCTIONS_WORKER_RUNTIME_VERSION')
  const WEBSITE_INSTANCE_ID = getEnvironmentVariable('WEBSITE_INSTANCE_ID')
  const WEBSITE_OWNER_NAME = getEnvironmentVariable('WEBSITE_OWNER_NAME')
  const WEBSITE_OS = getEnvironmentVariable('WEBSITE_OS')
  const WEBSITE_RESOURCE_GROUP = getEnvironmentVariable('WEBSITE_RESOURCE_GROUP')
  const WEBSITE_SITE_NAME = getEnvironmentVariable('WEBSITE_SITE_NAME')
  const WEBSITE_SKU = getEnvironmentVariable('WEBSITE_SKU')

  const { DD_AZURE_RESOURCE_GROUP } = getConfig()
  const isAzureFunction = FUNCTIONS_EXTENSION_VERSION !== undefined && FUNCTIONS_WORKER_RUNTIME !== undefined
  const isFlexConsumptionAzureFunction = isAzureFunction && WEBSITE_SKU === 'FlexConsumption'

  const subscriptionID = extractSubscriptionID(WEBSITE_OWNER_NAME)

  const siteName = WEBSITE_SITE_NAME

  const [siteKind, siteType] = isAzureFunction
    ? ['functionapp', 'function']
    : ['app', 'app']

  // Azure Functions on Flex Consumption plans require the `DD_AZURE_RESOURCE_GROUP` env var.
  // If this logic ever changes, update the logic in `libdatadog`, `serverless-components/src/datadog-trace-agent`,
  // and the serverless compat layers accordingly.
  const resourceGroup = isFlexConsumptionAzureFunction
    ? (DD_AZURE_RESOURCE_GROUP ?? WEBSITE_RESOURCE_GROUP ?? extractResourceGroup(WEBSITE_OWNER_NAME))
    : (WEBSITE_RESOURCE_GROUP ?? extractResourceGroup(WEBSITE_OWNER_NAME))

  return trimObject({
    functionRuntimeVersion: FUNCTIONS_EXTENSION_VERSION,
    instanceID: WEBSITE_INSTANCE_ID,
    instanceName: COMPUTERNAME,
    operatingSystem: WEBSITE_OS ?? os.platform(),
    resourceGroup,
    resourceID: buildResourceID(subscriptionID, siteName, resourceGroup),
    runtime: FUNCTIONS_WORKER_RUNTIME,
    runtimeVersion: FUNCTIONS_WORKER_RUNTIME_VERSION,
    siteKind,
    siteName,
    siteType,
    subscriptionID,
  })
}

function getAzureAppMetadata () {
  // WEBSITE_SITE_NAME is the unique name of the website instance within Azure App Services. Its
  // presence is used to determine if we are running in Azure App Service
  // See equivalent in dd-trace-dotnet:
  // https://github.com/DataDog/dd-trace-dotnet/blob/37030168b2996e549ba23231ae732874b53a37e6/tracer/src/Datadog.Trace/Util/EnvironmentHelpers.cs#L99-L155
  if (getEnvironmentVariable('WEBSITE_SITE_NAME') !== undefined) {
    return buildMetadata()
  }
}

function getAzureFunctionMetadata () {
  if (getIsAzureFunction()) {
    return buildMetadata()
  }
}

// Modeled after https://github.com/DataDog/libdatadog/blob/92272e90a7919f07178f3246ef8f82295513cfed/profiling/src/exporter/mod.rs#L187
// and https://github.com/DataDog/libdatadog/blob/f3994857a59bb5679a65967138c5a3aec418a65f/trace-utils/src/trace_utils.rs#L533
function getAzureTagsFromMetadata (metadata) {
  if (metadata === undefined) {
    return {}
  }
  return trimObject({
    'aas.environment.extension_version': metadata.extensionVersion,
    'aas.environment.function_runtime': metadata.functionRuntimeVersion,
    'aas.environment.instance_id': metadata.instanceID,
    'aas.environment.instance_name': metadata.instanceName,
    'aas.environment.os': metadata.operatingSystem,
    'aas.environment.runtime': metadata.runtime,
    'aas.environment.runtime_version': metadata.runtimeVersion,
    'aas.resource.group': metadata.resourceGroup,
    'aas.resource.id': metadata.resourceID,
    'aas.site.kind': metadata.siteKind,
    'aas.site.name': metadata.siteName,
    'aas.site.type': metadata.siteType,
    'aas.subscription.id': metadata.subscriptionID,
  })
}

/**
 * The Azure metadata as OTLP resource attributes: the semantic-convention ones the OpenTelemetry Azure resource
 * detectors set, except for an App Service app's instance ID, and the instance name as
 * azure.app_service.instance.name, which https://github.com/open-telemetry/semantic-conventions/pull/4223 proposes.
 * The Datadog backend turns them back into the tags of getAzureTagsFromMetadata() that it needs. The resource group
 * and site name are part of the resource ID.
 *
 * @param {ReturnType<typeof buildMetadata> | undefined} metadata
 */
function getAzureResourceAttributesFromMetadata (metadata) {
  if (metadata === undefined) {
    return {}
  }
  const isFunction = metadata.siteType === 'function'
  return trimObject({
    'cloud.provider': 'azure',
    'cloud.platform': isFunction ? 'azure.functions' : 'azure.app_service',
    'cloud.resource_id': metadata.resourceID,
    'cloud.account.id': metadata.subscriptionID,
    // The semantic conventions' name of the OS is "windows", where os.platform() has "win32"
    'os.type': metadata.operatingSystem === 'win32' ? 'windows' : metadata.operatingSystem,
    // An App Service app's instance ID has no semantic convention but service.instance.id, which the OpenTelemetry
    // App Service detector uses, but which is the runtime ID for Datadog, so only functions have theirs
    'faas.instance.id': isFunction ? metadata.instanceID : undefined,
    'azure.app_service.instance.name': metadata.instanceName,
  })
}

module.exports = {
  getAzureAppMetadata,
  getAzureFunctionMetadata,
  getAzureResourceAttributesFromMetadata,
  getAzureTagsFromMetadata,
}
