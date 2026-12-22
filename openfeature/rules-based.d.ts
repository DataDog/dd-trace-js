import type {
  DatadogCoreProvider,
  DatadogCoreProviderOptions,
} from '../vendor/dist/@datadog/openfeature-node-server/rules-based';

export {
  configurationToString,
  ConfigurationFetchError,
  fetchRulesConfiguration,
  configurationFromString,
  configurationFromRulesBinary,
  DatadogCoreProvider,
  ConfigurationPrecomputeError,
  precomputeConfiguration,
  fetchPrecomputedConfiguration,
  ExperimentationOptOutMode,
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
  PrecomputedConfigurationFetchOptions,
} from '../vendor/dist/@datadog/openfeature-node-server/rules-based';
export {
  getPrecomputedContext,
} from '../openfeature';
export type {
  ClientFingerprint,
  FlagSelection,
} from '../openfeature';

/** Explicitly owned tracking resources. Constructing a controller starts no writer or configuration source. */
export interface DatadogTrackingHooks {
  readonly hooks: ReadonlyArray<DatadogCoreProvider['hooks'][number]>;
  /** Spread into the provider options unchanged to share exposure deduplication and dependency state. */
  readonly providerOptions: Pick<DatadogCoreProviderOptions, 'exposureCache' | 'dependencyTelemetrySidecar'>;
  /** Call after tracer.init(). Earlier calls stay inactive; repeated calls while active have no effect. */
  initialize(): void;
  /** Stop accepting events and request a bounded drain. This is not an upload receipt. */
  shutdown(): void;
}

export function createDatadogExposureLoggingHook(): DatadogTrackingHooks;
export function createDatadogEvaluationLoggingHook(): DatadogTrackingHooks;
/**
 * Own the supplied controllers' lifecycle. A controller must belong to only one group.
 * At most one exposure controller can supply provider state.
 */
export function composeDatadogTrackingHooks(...controllers: DatadogTrackingHooks[]): DatadogTrackingHooks;
