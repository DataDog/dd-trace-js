'use strict'

const { IS_CLOUDFLARE_WORKERS } = require('../../datadog-core/src/cloudflare-workers')
const { getEnvironmentVariable, getValueFromEnvSources } = require('./config/helper')

const IS_AWS_LAMBDA = getEnvironmentVariable('AWS_LAMBDA_FUNCTION_NAME') !== undefined
const IS_AWS_LAMBDA_MICROVM = getEnvironmentVariable('AWS_LAMBDA_MICROVM_IMAGE_ARN') !== undefined
// Standard Lambda, whose sandbox freezes between invocations. Excludes Lambda Lite (native-http),
// Managed Instances (lambda-managed-instances) and MicroVMs.
const IS_STANDARD_AWS_LAMBDA = !IS_AWS_LAMBDA_MICROVM && ['on-demand', 'provisioned-concurrency', 'snap-start']
  .includes(getEnvironmentVariable('AWS_LAMBDA_INITIALIZATION_TYPE'))
const isVercelAtStartup = getEnvironmentVariable('VERCEL') === '1'

function getIsGCPFunction () {
  const isDeprecatedGCPFunction =
    getEnvironmentVariable('FUNCTION_NAME') !== undefined &&
    getEnvironmentVariable('GCP_PROJECT') !== undefined
  const isNewerGCPFunction =
    getEnvironmentVariable('K_SERVICE') !== undefined &&
    getEnvironmentVariable('FUNCTION_TARGET') !== undefined

  return isDeprecatedGCPFunction || isNewerGCPFunction
}

/**
 * Enable GCP Pub/Sub PUSH subscription tracing for Cloud Run (K_SERVICE present).
 * PUSH: GCP sends HTTP POST requests to the service with message data in headers.
 *
 * Stays on the env helper to avoid closing the
 * `config -> serverless -> config` import cycle.
 */
function enableGCPPubSubPushSubscription () {
  return getEnvironmentVariable('K_SERVICE') !== undefined &&
    getValueFromEnvSources('DD_TRACE_GCP_PUBSUB_PUSH_ENABLED')
}

function getIsAzureContainerApp () {
  return getEnvironmentVariable('CONTAINER_APP_NAME') !== undefined
}

function getIsAzureFunction () {
  return getEnvironmentVariable('FUNCTIONS_EXTENSION_VERSION') !== undefined &&
    getEnvironmentVariable('FUNCTIONS_WORKER_RUNTIME') !== undefined
}

function getIsFlexConsumptionAzureFunction () {
  return getIsAzureFunction() && getEnvironmentVariable('WEBSITE_SKU') === 'FlexConsumption'
}

function isInServerlessEnvironment () {
  const isGCPFunction = getIsGCPFunction()
  const isAzureFunction = getIsAzureFunction()

  return IS_AWS_LAMBDA_MICROVM || IS_AWS_LAMBDA || isGCPFunction || isAzureFunction || IS_CLOUDFLARE_WORKERS
}

/**
 * Gets tags describing the serverless platform where the tracer is running.
 *
 * @param {{ isVercel: boolean }} [platform] Detected serverless platform.
 * @returns {string[]|undefined}
 */
function getServerlessPlatformTags (platform = getServerlessPlatform()) {
  if (platform.isVercel) {
    return require('./serverless/vercel').getVercelPlatformTags()
  }
}

/**
 * Detects the serverless platform once while configuration is built.
 * @returns {{ isVercel: boolean }}
 */
function getServerlessPlatform () {
  return { isVercel: supportsServerlessTelemetryRetention() }
}

/**
 * Whether the current platform can retain an invocation for telemetry delivery.
 *
 * Add future serverless platforms here as they gain an equivalent retention hook.
 */
function supportsServerlessTelemetryRetention () {
  return isVercelAtStartup
}

/**
 * Creates delivery tracking for platforms with an invocation retention hook.
 */
function createServerlessDeliveryTracker () {
  if (IS_CLOUDFLARE_WORKERS) {
    return new (require('./serverless/cloudflare-workers').WorkersDeliveryTracker)()
  }
  if (supportsServerlessTelemetryRetention()) {
    return new (require('./serverless/telemetry-delivery-tracker'))()
  }
}

/**
 * Registers the lifecycle adapter selected by the detected serverless platform.
 * @param {{ flushAll?: (done: () => void) => void }} tracer
 */
function initializeServerlessTelemetry (tracer) {
  if (supportsServerlessTelemetryRetention()) {
    return require('./serverless/vercel').registerVercelTelemetryRetention(tracer)
  }
}

module.exports = {
  getServerlessPlatformTags,
  getServerlessPlatform,
  supportsServerlessTelemetryRetention,
  createServerlessDeliveryTracker,
  getIsGCPFunction,
  getIsAzureContainerApp,
  getIsAzureFunction,
  enableGCPPubSubPushSubscription,
  getIsFlexConsumptionAzureFunction,
  initializeServerlessTelemetry,
  IS_AWS_LAMBDA,
  IS_AWS_LAMBDA_MICROVM,
  IS_STANDARD_AWS_LAMBDA,
  // true only for a Node that bundles its own OpenSSL, whose CSPRNG keeps the snapshot's DRBG
  // state across a MicroVM clone resume
  NODE_BUNDLES_OPENSSL: process.config.variables.node_shared_openssl === false,
  IS_SERVERLESS: isInServerlessEnvironment(),
}
