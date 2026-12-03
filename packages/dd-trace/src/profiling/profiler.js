'use strict'

const { EventEmitter } = require('events')
const { setImmediate: yieldToEventLoop } = require('node:timers/promises')
const dc = require('dc-polyfill')
const crashtracker = require('../crashtracking')
const log = require('../log')
const { identityGeneration } = require('../microvm-lifecycle')
const { buildProfilingRuntime, getProfilingTags } = require('./config')
const { snapshotKinds } = require('./constants')
const { threadNamePrefix } = require('./profilers/shared')
const { isWebServerSpan, endpointNameFromTags, getStartedSpans } = require('./webspan-utils')

const profileSubmittedChannel = dc.channel('datadog:profiling:profile-submitted')
const spanFinishedChannel = dc.channel('dd-trace:span:finish')
const freezeChannel = dc.channel('datadog:microvm:freeze')
const thawChannel = dc.channel('datadog:microvm:thaw')

function findWebSpan (startedSpans, spanId) {
  for (let i = startedSpans.length; --i >= 0;) {
    const ispan = startedSpans[i]
    const context = ispan.context()
    if (context._spanId === spanId) {
      if (isWebServerSpan(context.getTags())) {
        return true
      }
      spanId = context._parentId
    }
  }
  return false
}

const MISSING_SOURCE_MAPS_TOKEN = 'dd:has-missing-map-files'

function profileHasMissingSourceMaps (profile) {
  const strings = profile?.stringTable?.strings
  if (!strings) return false
  return profile.comment?.some(idx => strings[idx] === MISSING_SOURCE_MAPS_TOKEN) ?? false
}

function processInfo (infos, info, type) {
  if (info !== undefined) {
    infos[type] = info
  }
}

// Route pprof through the central log module so logLevel applies.
const pprofLogger = {
  trace: (...args) => log.trace(...args),
  debug: (...args) => log.debug(...args),
  info: (...args) => log.info(...args),
  warn: (...args) => log.warn(...args),
  error: (...args) => log.error(...args),
  fatal: (...args) => log.error(...args),
}

class Profiler extends EventEmitter {
  #compressionFn
  #compressionFnInitialized = false
  #compressionOptions
  #config
  #customLabelKeys = new Set()
  #enabled = false
  #endpointCounts = new Map()
  #exporters
  #flushInterval
  #lastStart
  #profileSeq = 0
  #profilers
  #spanFinishListener
  #startFailed = false
  #stopping
  #systemInfoReport
  #currentSnapshotTags
  #timer
  #uploadCompression

  constructor () {
    super()
    this._timeoutInterval = undefined
  }

  // The collection timer is stopped for the MicroVM snapshot and re-armed in each clone.
  #onFreeze = () => {
    clearTimeout(this.#timer)
    this.#timer = undefined
  }

  // The samples and endpoint counts recorded before the snapshot belong to no clone. The heap
  // profile is a snapshot of live allocations, so discarding one would not change the next.
  #onThaw = () => {
    const startDate = this.#lastStart
    const endDate = new Date()
    crashtracker.withProfilerSerializing(() => {
      for (const profiler of this.#profilers) {
        if (profiler.type !== 'space') profiler.profile(true, startDate, endDate)
      }
    })
    this.#endpointCounts.clear()
    // Thaw runs after the identity refresh, so this picks up the clone's runtime-id.
    this.#currentSnapshotTags = getProfilingTags(this.#config)
    this._capture(this._timeoutInterval, endDate)
  }

  get serverless () { return false }

  get flushInterval () {
    return this.#flushInterval
  }

  get enabled () {
    return this.#enabled
  }

  /**
   * True while a stop()'s final collection is still encoding and exporting. The profiler no
   * longer samples, but it also can not be started again until that settles and 'stopped' fires.
   */
  isStopping () {
    return this.#stopping !== undefined
  }

  /**
   * Types of the running profilers (e.g. 'wall', 'space', 'events'), plus 'cpu' when the wall
   * profiler also collects CPU time and 'allocations' when the space profiler also collects
   * allocations. Empty while the profiler isn't running.
   *
   * @returns {string[]}
   */
  getRunningTypes () {
    if (!this.#enabled) return []
    const types = []
    for (const profiler of this.#profilers) {
      types.push(profiler.type)
      if (profiler.collectsCpuTime) types.push('cpu')
      if (profiler.collectsAllocations) types.push('allocations')
    }
    return types
  }

  /**
   * Declares the set of custom label keys that will be used with
   * {@link runWithLabels}. This is used for profile upload metadata and
   * for pprof serialization optimization (low-cardinality deduplication).
   *
   * @param {Iterable<string>} keys - Custom label key names
   */
  setCustomLabelKeys (keys) {
    this.#customLabelKeys.clear()
    for (const key of keys) {
      this.#customLabelKeys.add(key)
    }
    this.#applyCustomLabelKeys()
  }

  #applyCustomLabelKeys () {
    if (this.#profilers) {
      for (const profiler of this.#profilers) {
        profiler.setCustomLabelKeys?.(this.#customLabelKeys)
      }
    }
  }

  /**
   * Runs a function with custom profiling labels attached to wall profiler samples.
   *
   * @param {Record<string, string | number>} labels - Custom labels to attach
   * @param {function(): T} fn - Function to execute with the labels
   * @returns {T} The return value of fn
   * @template T
   */
  runWithLabels (labels, fn) {
    if (!this.#enabled || !this.#profilers) {
      return fn()
    }
    for (const profiler of this.#profilers) {
      if (profiler.runWithLabels) {
        return profiler.runWithLabels(labels, fn)
      }
    }
    return fn()
  }

  #getCompressionFn () {
    if (!this.#compressionFnInitialized) {
      this.#compressionFnInitialized = true
      try {
        const { promisify } = require('util')
        const zlib = require('zlib')
        const { method, level: clevel } = this.#uploadCompression
        switch (method) {
          case 'gzip':
            this.#compressionFn = promisify(zlib.gzip)
            if (clevel !== undefined) {
              this.#compressionOptions = {
                level: clevel,
              }
            }
            break
          case 'zstd':
            // eslint-disable-next-line n/no-unsupported-features/node-builtins
            if (typeof zlib.zstdCompress === 'function') {
              // eslint-disable-next-line n/no-unsupported-features/node-builtins
              this.#compressionFn = promisify(zlib.zstdCompress)
              if (clevel !== undefined) {
                this.#compressionOptions = {
                  params: {
                    // eslint-disable-next-line n/no-unsupported-features/node-builtins
                    [zlib.constants.ZSTD_c_compressionLevel]: clevel,
                  },
                }
              }
            } else {
              const { zstd_compress: zstdCompress } = require('@datadog/libdatadog')
              const level = clevel ?? 0 // 0 is zstd default compression level
              this.#compressionFn = (buffer) => Promise.resolve(Buffer.from(zstdCompress(buffer, level)))
            }
            break
        }
      } catch (error) {
        log.error(error)
      }
    }
    return this.#compressionFn
  }

  /**
   * @param {import('../config/config-base')} config - Tracer configuration
   */
  start (config) {
    if (this.enabled) return true
    // Initialization failures such as an unavailable native pprof binding are not expected to
    // recover within the lifetime of this process. Preserve that decision without pretending the
    // profiler is running or retrying setup on every subsequent config publication.
    if (this.#startFailed) return false

    // A prior stop()'s shutdown collection may still be encoding/exporting via #tags,
    // #exporters and #endpointCounts, which this start() would overwrite out from under it.
    // Refuse rather than queue: the caller owns the decision of what to do once the shutdown
    // settles, and by then its configuration may no longer be the one requested here. This is
    // thrown outside the setup try/catch below so it does not count as a permanent start failure.
    if (this.#stopping) {
      throw new Error('Cannot start the profiler while a shutdown collection is still in flight')
    }

    try {
      const { tags: snapshotTags, exporters, flushInterval, profilers, uploadCompression, systemInfoReport } =
        buildProfilingRuntime(config)
      this.#config = config
      this.#exporters = exporters
      this.#flushInterval = flushInterval
      this.#profilers = profilers
      this.#currentSnapshotTags = snapshotTags
      // A restart is installed only after the prior shutdown collection settles, so any endpoint
      // counts left behind by a collection that produced no encodable profiles belong to the old run.
      this.#endpointCounts.clear()
      // Compression is initialized lazily and cached for a profiling run. A restarted profiler
      // must derive it again from the newly built runtime instead of retaining the prior method
      // or options.
      this.#compressionFn = undefined
      this.#compressionFnInitialized = false
      this.#compressionOptions = undefined
      this.#uploadCompression = uploadCompression
      this.#systemInfoReport = systemInfoReport
      if (this.#customLabelKeys.size > 0) {
        this.#applyCustomLabelKeys()
      }

      this._setInterval()
      // Log errors if the source map finder fails, but don't prevent the rest
      // of the profiler from running without source maps.
      let mapper
      const { setLogger, SourceMapper } = require('@datadog/pprof')
      setLogger(pprofLogger)

      if (config.DD_PROFILING_SOURCE_MAP) {
        mapper = new SourceMapper(config.DD_PROFILING_DEBUG_SOURCE_MAPS)
        mapper.loadDirectory(process.cwd())
          .then(() => {
            if (config.DD_PROFILING_DEBUG_SOURCE_MAPS) {
              const count = mapper.infoMap.size
              // eslint-disable-next-line eslint-rules/eslint-log-printf-style
              log.debug(() => {
                return count === 0
                  ? 'Found no source maps'
                  : `Found source maps for following files: [${[...mapper.infoMap.keys()].join(', ')}]`
              })
            }
          })
          .catch((error) => {
            log.error(error)
          })
      }

      // Setup above does not start any sampler runtime resources. From this point onward, #stop()
      // can safely clean up a partial start because #profilers and the rest of the runtime exist.
      this.#enabled = true
      const start = new Date()
      const nearOOMCallback = this.#nearOOMExport.bind(this)
      for (const profiler of profilers) {
        // TODO: move this out of Profiler when restoring sourcemap support
        profiler.start({
          mapper,
          nearOOMCallback,
        })
        log.debug('Started %s profiler in %s thread', profiler.type, threadNamePrefix)
      }

      if (config.DD_PROFILING_ENDPOINT_COLLECTION_ENABLED) {
        this.#spanFinishListener = this.#onSpanFinish.bind(this)
        spanFinishedChannel.subscribe(this.#spanFinishListener)
      }

      freezeChannel.subscribe(this.#onFreeze)
      thawChannel.subscribe(this.#onThaw)

      this._capture(this._timeoutInterval, start)
    } catch (error) {
      log.error(error)
      this.#startFailed = true
      if (this.enabled) {
        try {
          this.#stop()
        } catch (stopError) {
          // A cleanup failure must not leave the public running state stuck at true or escape into
          // the customer application.
          this.#enabled = false
          log.error(stopError)
        }
      }
      return false
    }

    return true
  }

  #nearOOMExport (profileType, encodedProfile, info) {
    const start = this.#lastStart
    const end = new Date()
    const infos = this.#createInitialInfos()
    processInfo(infos, info, profileType)
    this.#submit({
      [profileType]: encodedProfile,
    }, infos, start, end, this.#currentSnapshotTags, snapshotKinds.ON_OUT_OF_MEMORY)
  }

  _setInterval () {
    this._timeoutInterval = this.#flushInterval
  }

  /**
   * Stops the profiler after collecting and exporting one final profile. That export outlives
   * this call: {@link isStopping} returns true and start() throws until it settles, at which
   * point a 'stopped' event is emitted.
   */
  stop () {
    if (!this.enabled) return

    // collect and export current profiles
    // once collect returns, profilers can be safely stopped
    this.#stopping = this._collect(snapshotKinds.ON_SHUTDOWN, false)
      .catch(error => {
        // _collect() contains its own failures, but its cleanup can still throw. Nothing awaits
        // this shutdown chain, so consume and log that failure instead of leaking a rejection.
        log.error(error)
      })
      .finally(() => {
        this.#stopping = undefined
        // Nothing awaits this promise, so a listener throwing here would become an unhandled
        // rejection instead of reaching whoever requested the stop.
        try {
          this.emit('stopped')
        } catch (error) {
          log.error(error)
        }
      })
    this.#stop()
  }

  #stop () {
    if (!this.enabled) return

    this.#enabled = false

    if (this.#spanFinishListener !== undefined) {
      spanFinishedChannel.unsubscribe(this.#spanFinishListener)
      this.#spanFinishListener = undefined
    }

    freezeChannel.unsubscribe(this.#onFreeze)
    thawChannel.unsubscribe(this.#onThaw)

    for (const profiler of this.#profilers) {
      profiler.stop()
      log.debug('Stopped %s profiler in %s thread', profiler.type, threadNamePrefix)
    }

    clearTimeout(this.#timer)
    this.#timer = undefined
  }

  _capture (timeout, start) {
    if (!this.enabled) return
    this.#lastStart = start
    if (this.#timer && timeout === this._timeoutInterval) {
      this.#timer.refresh()
    } else {
      this.#timer = setTimeout(() => this._collect(snapshotKinds.PERIODIC), timeout)
      this.#timer.unref?.()
    }
  }

  #onSpanFinish (span) {
    const context = span.context()
    const tags = context.getTags()
    if (!isWebServerSpan(tags)) return

    const endpointName = endpointNameFromTags(tags)
    // Make sure this is the outermost web span, just in case so we don't overcount
    if (!endpointName || findWebSpan(getStartedSpans(context), context._parentId)) return

    let counter = this.#endpointCounts.get(endpointName)
    if (counter === undefined) {
      counter = { count: 1 }
      this.#endpointCounts.set(endpointName, counter)
    } else {
      counter.count++
    }
  }

  #createInitialInfos () {
    return {
      serverless: this.serverless,
      settings: this.#systemInfoReport,
      hasMissingSourceMaps: false,
    }
  }

  async _collect (snapshotKind, restart = true) {
    if (!this.enabled) return

    try {
      if (this.#profilers.length === 0) {
        throw new Error('No profile types configured.')
      }

      const startDate = this.#lastStart
      const endDate = new Date()
      const snapshotTags = this.#currentSnapshotTags
      const generation = identityGeneration()
      const profiles = []

      crashtracker.withProfilerSerializing(() => {
        // collect profiles synchronously so that profilers can be safely stopped asynchronously
        for (const profiler of this.#profilers) {
          const info = profiler.getInfo()
          const profile = profiler.profile(restart, startDate, endDate)
          if (!restart) {
            log.debug('Stopped %s profiler in %s thread', profiler.type, threadNamePrefix)
          }
          if (!profile) continue
          profiles.push({ profiler, profile, info })
        }
      })

      if (restart) {
        this.#currentSnapshotTags = getProfilingTags(this.#config)
        this._capture(this._timeoutInterval, endDate)
      }

      let hasEncoded = false

      const encodedProfiles = {}
      const infos = this.#createInitialInfos()
      const compressionFn = this.#getCompressionFn()

      // encode and export asynchronously
      const encodeProfile = async ({ profiler, profile, info }) => {
        try {
          const encoded = await profiler.encode(profile)
          const compressed = encoded instanceof Buffer && compressionFn !== undefined
            ? await compressionFn(encoded, this.#compressionOptions)
            : encoded
          encodedProfiles[profiler.type] = compressed
          if (profileHasMissingSourceMaps(profile)) {
            infos.hasMissingSourceMaps = true
          }
          processInfo(infos, info, profiler.type)
          // eslint-disable-next-line eslint-rules/eslint-log-printf-style
          log.debug(() => {
            const profileJson = JSON.stringify(profile, (_, value) => {
              return typeof value === 'bigint' ? value.toString() : value
            })
            return `Collected ${profiler.type} profile: ` + profileJson
          })
          hasEncoded = true
        } catch (error) {
          // If encoding one of the profile types fails, we should still try to
          // encode and submit the other profile types.
          log.error(error)
        }
      }

      const encodings = []
      for (const profile of profiles) {
        // Separate synchronous encoder prefixes without waiting for compression/export to finish.
        // eslint-disable-next-line no-await-in-loop -- Encoder starts must yield, not their entire async tasks.
        await yieldToEventLoop()
        encodings.push(encodeProfile(profile))
      }
      await Promise.all(encodings)

      // A collection that spans the MicroVM snapshot holds the profile of the snapshotted process.
      // The clone must not submit it, nor spend the endpoint counts it recorded itself.
      if (hasEncoded && generation === identityGeneration()) {
        await this.#submit(encodedProfiles, infos, startDate, endDate, snapshotTags, snapshotKind)
        profileSubmittedChannel.publish()
        log.debug('Submitted profiles')
      }
    } catch (error) {
      log.error(error)
      this.#stop()
    }
  }

  /**
   * @param {Record<string, Buffer|string>} profiles
   * @param {Record<string, unknown>} infos
   * @param {Date} start
   * @param {Date} end
   * @param {Record<string, string|number|boolean|undefined>} snapshotTags
   * @param {string} snapshotKind
   */
  #submit (profiles, infos, start, end, snapshotTags, snapshotKind) {
    // Flatten endpoint counts
    const endpointCounts = {}
    for (const [endpoint, { count }] of this.#endpointCounts) {
      endpointCounts[endpoint] = count
    }
    this.#endpointCounts.clear()

    snapshotTags.snapshot = snapshotKind
    snapshotTags.profile_seq = this.#profileSeq++
    const customAttributes = this.#customLabelKeys.size > 0
      ? [...this.#customLabelKeys]
      : undefined
    const exportSpec = { profiles, infos, start, end, tags: snapshotTags, endpointCounts, customAttributes }
    const tasks = this.#exporters.map(exporter =>
      exporter.export(exportSpec).catch(error => {
        log.warn(error)
      })
    )

    return Promise.all(tasks)
  }
}

class ServerlessProfiler extends Profiler {
  #profiledIntervals = 0
  #interval = 1 // seconds
  #flushAfterIntervals

  constructor () {
    super()
    this.#profiledIntervals = 0
    this.#interval = 1
    this.#flushAfterIntervals = undefined
  }

  get serverless () { return true }

  get profiledIntervals () {
    return this.#profiledIntervals
  }

  _setInterval () {
    this._timeoutInterval = this.#interval * 1000
    this.#flushAfterIntervals = this.flushInterval / 1000
  }

  async _collect (snapshotKind, restart = true) {
    if (this.#profiledIntervals >= this.#flushAfterIntervals || !restart) {
      this.#profiledIntervals = 0
      await super._collect(snapshotKind, restart)
    } else {
      this.#profiledIntervals += 1
      this._capture(this._timeoutInterval, new Date())
      // Don't submit profile until 65 (flushAfterIntervals) intervals have elapsed
    }
  }
}

module.exports = { Profiler, ServerlessProfiler }
