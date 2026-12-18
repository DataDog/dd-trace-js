'use strict'

const { TELEMETRY_DISTRIBUTION_RELATIVE_ACCURACY } = require('../constants')
const { sendData } = require('./send-data')

let LogCollapsingLowestDenseDDSketch

function getId (type, namespace, name, tags) {
  return `${type}:${namespace}.${name}:${tagArray(tags).sort().join(',')}`
}

function tagArray (tags = {}) {
  if (Array.isArray(tags)) return tags
  const list = []
  for (const [key, value] of Object.entries(tags)) {
    list.push(`${key}:${value}`.toLowerCase())
  }
  return list
}

function now () {
  return Date.now() / 1e3
}

function mapToJsonArray (map, filter) {
  const array = []
  for (const value of map.values()) {
    if (!filter || filter(value)) {
      array.push(value.toJSON())
    }
  }
  return array
}

/**
 * @param {Metric} metric
 */
function hasPoints (metric) {
  return metric.hasPoints()
}

function createSketch () {
  if (LogCollapsingLowestDenseDDSketch === undefined) {
    ({ LogCollapsingLowestDenseDDSketch } = require('../../../../vendor/dist/@datadog/sketches-js'))
  }
  return new LogCollapsingLowestDenseDDSketch({ relativeAccuracy: TELEMETRY_DISTRIBUTION_RELATIVE_ACCURACY })
}

class Metric {
  constructor (namespace, metric, common, tags) {
    this.namespace = namespace.toString()
    this.metric = common ? metric : `nodejs.${metric}`
    this.tags = tagArray(tags)
    this.common = common

    this.points = []
  }

  toString () {
    const { namespace, metric } = this
    return `${namespace}.${metric}`
  }

  reset () {
    this.points = []
  }

  hasPoints () {
    return this.points.length > 0
  }

  track () {
    throw new Error('not implemented')
  }

  toJSON () {
    const { metric, points, interval, type, tags, common } = this
    return {
      metric,
      points,
      interval,
      type,
      tags,
      common,
    }
  }
}

class CountMetric extends Metric {
  get type () {
    return 'count'
  }

  inc (value) {
    return this.track(value)
  }

  dec (value = 1) {
    return this.track(-value)
  }

  track (value = 1) {
    if (this.points.length) {
      this.points[0][1] += value
    } else {
      this.points.push([now(), value])
    }
  }
}

class DistributionMetric extends Metric {
  /**
   * @param {MetricsCollection} namespace
   * @param {string} metric
   * @param {boolean} common
   * @param {string[]|Record<string, string|number|boolean>|undefined} tags
   */
  constructor (namespace, metric, common, tags) {
    super(namespace, metric, common, tags)

    this.sketch = undefined
    this.pointCount = 0
  }

  get type () {
    return 'distribution'
  }

  reset () {
    super.reset()
    this.sketch = undefined
    this.pointCount = 0
  }

  hasPoints () {
    return this.pointCount > 0
  }

  /**
   * @param {number} [value]
   * @param {number} [count] - The number of times the value was observed, which must be a positive integer
   */
  track (value = 1, count = 1) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return

    if (this.sketch === undefined) {
      this.sketch = createSketch()
    }

    this.sketch.accept(value, count)
    this.pointCount += count
  }

  /**
   * @returns {{ metric: string, sketch_b64: string, common: boolean, tags: string[] }}
   */
  toJSON () {
    const { metric, tags, common } = this
    return {
      metric,
      sketch_b64: Buffer.from(this.sketch.toProto()).toString('base64'),
      common,
      tags,
    }
  }
}

class GaugeMetric extends Metric {
  get type () {
    return 'gauge'
  }

  mark (value) {
    return this.track(value)
  }

  track (value = 1) {
    this.points.push([now(), value])
  }
}

class RateMetric extends Metric {
  constructor (namespace, metric, common, tags, interval) {
    super(namespace, metric, common, tags)

    this.interval = interval
    this.rate = 0
  }

  get type () {
    return 'rate'
  }

  reset () {
    super.reset()
    this.rate = 0
  }

  track (value = 1) {
    this.rate += value
    const rate = this.interval ? (this.rate / this.interval) : 0
    this.points = [[now(), rate]]
  }
}

const metricsTypes = {
  count: CountMetric,
  distribution: DistributionMetric,
  gauge: GaugeMetric,
  rate: RateMetric,
}

class MetricsCollection extends Map {
  constructor (namespace) {
    super()
    this.namespace = namespace
  }

  reset () {
    for (const metric of this.values()) {
      metric.reset()
    }
  }

  toString () {
    return this.namespace
  }

  toJSON () {
    if (!this.size) return

    const series = mapToJsonArray(this, hasPoints)

    if (!series.length) return

    const { namespace } = this
    return {
      namespace,
      series,
    }
  }
}

function getMetric (collection, type, name, tags, interval) {
  const metricId = getId(type, collection, name, tags)

  let metric = collection.get(metricId)
  if (metric) return metric

  const Factory = metricsTypes[type]
  if (!Factory) {
    throw new Error(`Unknown metric type ${type}`)
  }

  metric = new Factory(collection, name, true, tags, interval)
  collection.set(metricId, metric)

  return metric
}

class Namespace {
  constructor (namespace) {
    this.distributions = new MetricsCollection(namespace)
    this.metrics = new MetricsCollection(namespace)
  }

  reset () {
    this.metrics.reset()
    this.distributions.reset()
  }

  count (name, tags) {
    return getMetric(this.metrics, 'count', name, tags)
  }

  gauge (name, tags) {
    return getMetric(this.metrics, 'gauge', name, tags)
  }

  rate (name, interval, tags) {
    return getMetric(this.metrics, 'rate', name, tags, interval)
  }

  distribution (name, tags) {
    return getMetric(this.distributions, 'distribution', name, tags)
  }

  toJSON () {
    const { distributions, metrics } = this
    return {
      metrics: metrics.toJSON(),
      sketches: distributions.toJSON(),
    }
  }
}

class NamespaceManager extends Map {
  namespace (name) {
    let ns = this.get(name)
    if (ns) return ns

    ns = new Namespace(name)
    this.set(name, ns)
    return ns
  }

  toJSON () {
    return mapToJsonArray(this)
  }

  send (config, application, host, onDone) {
    let pending = 1
    let completed = false
    const completeOne = typeof onDone === 'function'
      ? () => {
          if (--pending === 0 && !completed) {
            completed = true
            onDone()
          }
        }
      : undefined

    for (const namespace of this.values()) {
      const { metrics, sketches } = namespace.toJSON()

      if (metrics) {
        if (completeOne) {
          pending++
          sendData(config, application, host, 'generate-metrics', metrics, completeOne)
        } else {
          sendData(config, application, host, 'generate-metrics', metrics)
        }
      }

      if (sketches) {
        if (completeOne) {
          pending++
          sendData(config, application, host, 'sketches', sketches, completeOne)
        } else {
          sendData(config, application, host, 'sketches', sketches)
        }
      }

      // TODO: This could also be clear() but then it'd have to rebuild all
      // metric instances on every send. This may be desirable if we want tags
      // with high cardinality and variability over time.
      namespace.reset()
    }

    completeOne?.()
  }
}

const manager = new NamespaceManager()

module.exports = {
  CountMetric,
  DistributionMetric,
  GaugeMetric,
  RateMetric,
  MetricsCollection,
  Namespace,
  NamespaceManager,
  manager,
}
