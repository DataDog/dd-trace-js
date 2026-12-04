export {
  configurationToString,
  ConfigurationFetchError,
  fetchRulesConfiguration,
  configurationFromString,
  configurationFromRulesBinary,
  DatadogCoreProvider,
  ConfigurationPrecomputeError,
  precomputeConfiguration,
} from '../vendor/dist/@datadog/openfeature-node-server/rules-based';
export type {
  ConfigurationFetchErrorCode,
  FlagsConfiguration,
  FlagsConfigurationWire,
  RulesConfigurationFetchOptions,
  DatadogCoreProviderOptions,
  ConfigurationPrecomputeErrorCode,
  PrecomputeConfigurationOptions,
  PrecomputeEvaluationError,
} from '../vendor/dist/@datadog/openfeature-node-server/rules-based';
export {
  getPrecomputedContext,
  fetchPrecomputedConfiguration,
  ExperimentationOptOutMode,
} from '../openfeature';
export type {
  ClientFingerprint,
  FlagSelection,
  PrecomputedConfigurationFetchOptions,
} from '../openfeature';

type ExposureTrackingState = ReturnType<
  typeof import('../vendor/dist/@datadog/openfeature-node-server/rules-based').createExposureTracking
>;

/** Explicitly owned tracking resources. Constructing a controller starts no writer or configuration source. */
export interface DatadogTrackingHooks {
  readonly hooks: ReadonlyArray<ReturnType<ExposureTrackingState['createHook']>>;
  /** Spread into the provider options unchanged to share exposure deduplication and dependency state. */
  readonly providerOptions: Partial<ExposureTrackingState['providerOptions']>;
  /** Call after tracer.init(). Repeated calls while active have no effect. */
  initialize(): void;
  /** Stop accepting events and request a bounded drain. This is not an upload receipt. */
  shutdown(): void;
}

export function createDatadogExposureLoggingHook(): DatadogTrackingHooks;
export function createDatadogEvaluationLoggingHook(): DatadogTrackingHooks;
/** Own the supplied controllers' lifecycle. At most one exposure controller can supply provider state. */
export function composeDatadogTrackingHooks(...controllers: DatadogTrackingHooks[]): DatadogTrackingHooks;
