// Each Mocha root owns its observer state, including when the bundler reuses this module.
export default function initializeBrowserSupport () {
  // No optional chaining or nullish coalescing in this file: Cypress 12 bundles it with webpack 4,
  // whose parser predates both, and its babel-loader skips node_modules.

  // Passive inspection preserves cached data without evaluating user accessors.
  function browserRetryDescriptor (value, key) {
    for (let current = value; current; current = Object.getPrototypeOf(current)) {
      const property = Object.getOwnPropertyDescriptor(current, key)
      if (property) return property
    }
  }

  function snapshotBrowserRetries (value, previous, seen = new WeakMap()) {
    if (!value || typeof value !== 'object') return value
    if (seen.has(value)) return seen.get(value)
    const result = Array.isArray(value) ? [] : {}
    seen.set(value, result)
    for (const key in value) {
      const property = browserRetryDescriptor(value, key)
      const entry = property && 'value' in property
        ? snapshotBrowserRetries(property.value, previous && previous[key], seen)
        : previous && previous[key]
      Object.defineProperty(result, key, { value: entry, enumerable: true, writable: true, configurable: true })
    }
    return result
  }

  function browserRetriesEqual (left, right) {
    const previous = snapshotBrowserRetries(left)
    return Cypress._.isEqual(previous, snapshotBrowserRetries(right, previous))
  }

  const annotationsKey = Symbol.for('dd-trace:test-annotations')
  const emptyAnnotations = { mustFail: false, noAutoRetry: false }
  let frameworkRetries = 0
  let hasSuiteConfig = false
  let isTextTerminal = false
  let hasBrowserRetries = false
  let browserRetries
  const initialBrowserRetries = snapshotBrowserRetries(Cypress.config('retries'))
  let originalRetries
  let configuredRetries
  let browserRetrySelection
  let browserRetryAccessor
  const browserRetryObjects = new WeakMap()
  // Saved options keep their provenance when moved to a different retry root.
  const browserRetryChildren = new WeakMap()
  const browserRetryTargets = new WeakMap()
  const browserConfigStates = new WeakMap()
  const nativeAccessorBudgets = new WeakMap()
  let computingNativeRetries = false
  let nativeRetryValue
  let nativeRetryExperimental
  const unwrapBrowserRetries = value => browserRetryTargets.get(value) || value
  const cypressConfig = Cypress.config

  // Getter values are mutable native objects. Track the written path, rather than
  // mistaking untouched injected fields for developer configuration.
  function overlayBrowserRetries (native, configured, actual) {
    actual = snapshotBrowserRetries(actual, configured)
    if (browserRetriesEqual(configured, actual)) return snapshotBrowserRetries(native)
    if (!actual || typeof actual !== 'object' || !configured || typeof configured !== 'object') {
      return snapshotBrowserRetries(actual)
    }
    if (typeof native === 'number') native = { runMode: native, openMode: native }
    const result = native && typeof native === 'object' ? snapshotBrowserRetries(native) : {}
    for (const key of Object.keys(actual)) {
      if (!browserRetriesEqual(configured[key], actual[key])) {
        result[key] = overlayBrowserRetries(result[key], configured[key], actual[key])
      }
    }
    for (const key of Object.keys(configured)) {
      // Cypress 6 predates Object.hasOwn.
      // eslint-disable-next-line prefer-object-has-own
      if (!Object.prototype.hasOwnProperty.call(actual, key)) delete result[key]
    }
    return result
  }

  // Cypress retry objects contain first-level experimental options with primitive fields.
  function rememberBrowserRetryChild (metadata, key, value, explicit) {
    const raw = unwrapBrowserRetries(value)
    if (!raw || typeof raw !== 'object') return
    if (browserRetryChildren.has(raw)) {
      const child = browserRetryChildren.get(raw)
      metadata.children.set(raw, child)
      return child
    }
    const child = {
      owner: metadata,
      raw,
      key,
      initial: snapshotBrowserRetries(raw),
      configured: snapshotBrowserRetries(metadata.observed && metadata.observed[key]),
      observed: snapshotBrowserRetries(raw),
      native: explicit ? snapshotBrowserRetries(raw) : undefined,
      nativeReady: Boolean(explicit),
      writes: [],
    }
    metadata.children.set(raw, child)
    browserRetryChildren.set(raw, child)
    if (hasSuiteConfig) initializeBrowserRetryChild(child)
    else metadata.pendingChildren.push(child)
    return child
  }

  function initializeBrowserRetryChild (child) {
    // A deferred child is initialized from its original root, not the root that later selects it.
    const owner = child.owner
    if (!owner.nativeReady && hasSuiteConfig) initializeBrowserRetryMetadata(owner)
    if (!owner.nativeReady) return
    if (!child.nativeReady) {
      child.native = overlayBrowserRetries(owner.native && owner.native[child.key], child.configured, child.initial)
      child.nativeReady = true
    }
    const writes = child.writes.splice(0)
    if (writes.length) child.observed = snapshotBrowserRetries(child.initial)
    for (const write of writes) {
      if (write.raw) {
        child.native = overlayBrowserRetries(child.native, write.observed, write.raw)
        child.observed = snapshotBrowserRetries(write.raw)
      } else {
        child.native = updateBrowserRetryPath(child.native, [write.key], write.value, write.deleted)
        child.observed = updateBrowserRetryPath(child.observed, [write.key], write.value, write.deleted)
      }
    }
  }

  function refreshBrowserRetryChild (metadata, child) {
    if (hasSuiteConfig) {
      initializeBrowserRetryMetadata(metadata)
      initializeBrowserRetryChild(child)
      child.native = overlayBrowserRetries(child.native, child.observed, child.raw)
    } else if (!browserRetriesEqual(child.observed, child.raw)) {
      child.writes.push({ observed: snapshotBrowserRetries(child.observed), raw: snapshotBrowserRetries(child.raw) })
    }
    child.observed = snapshotBrowserRetries(child.raw)
  }

  function recordBrowserRetryChild (metadata, child, key, value, deleted) {
    if (hasSuiteConfig) {
      initializeBrowserRetryMetadata(metadata)
      initializeBrowserRetryChild(child)
      child.native = updateBrowserRetryPath(child.native, [key], value, deleted)
    } else child.writes.push({ key, value: snapshotBrowserRetries(value), deleted })
    child.observed = updateBrowserRetryPath(child.observed, [key], value, deleted)
  }

  function captureBrowserRetryChild (metadata, key, value) {
    const child = rememberBrowserRetryChild(metadata, key, value, true)
    if (child) refreshBrowserRetryChild(metadata, child)
    return child
  }

  function initializeBrowserRetryMetadata (metadata) {
    if (!hasSuiteConfig) return
    if (!metadata.nativeReady) {
      metadata.native = overlayBrowserRetries(originalRetries, configuredRetries, metadata.initial)
      metadata.nativeReady = true
    }
    const writes = metadata.writes.splice(0)
    for (const child of metadata.pendingChildren.splice(0)) initializeBrowserRetryChild(child)
    if (writes.length) metadata.observed = snapshotBrowserRetries(metadata.initial)
    for (const write of writes) {
      if (write.raw) {
        metadata.native = overlayBrowserRetries(metadata.native, write.observed, write.raw)
        metadata.observed = snapshotBrowserRetries(write.raw)
        selectBrowserRetryMetadata(metadata)
      } else recordBrowserRetryPath(metadata, write.path, write.value, write.deleted, write.child)
    }
  }

  /**
   * @param {object|number|undefined} retries
   * @param {Array<string|symbol>} path
   * @param {unknown} value
   * @param {boolean} deleted
   */
  function updateBrowserRetryPath (retries, path, value, deleted) {
    if (typeof retries === 'number') retries = { runMode: retries, openMode: retries }
    if (!retries || typeof retries !== 'object') retries = {}
    let current = retries
    for (let i = 0; i < path.length - 1; i++) {
      const key = path[i]
      if (!current[key] || typeof current[key] !== 'object') current[key] = {}
      current = current[key]
    }
    // Cypress 6 uses an older browser without Array.prototype.at.
    // eslint-disable-next-line unicorn/prefer-at
    const key = path[path.length - 1]
    if (deleted) delete current[key]
    else current[key] = snapshotBrowserRetries(value)
    return retries
  }

  function recordBrowserRetryPath (metadata, path, value, deleted, child) {
    // Track only the known write: unrelated raw aliases can change other paths before selection.
    if (!hasSuiteConfig) {
      metadata.observed = updateBrowserRetryPath(metadata.observed, path, value, deleted)
      metadata.writes.push({ path, value: snapshotBrowserRetries(value), deleted, child })
      return
    }
    initializeBrowserRetryMetadata(metadata)
    metadata.observed = updateBrowserRetryPath(metadata.observed, path, value, deleted)
    if (child) refreshBrowserRetryChild(metadata, child)
    metadata.native = updateBrowserRetryPath(metadata.native, path, child ? child.native : value, deleted)
    selectBrowserRetryMetadata(metadata)
  }

  function peekBrowserRetries () {
    const property = browserRetryDescriptor(cypressConfig.call(Cypress), 'retries')
    if (property && 'value' in property) return property.value
    if (getBrowserRetryAccessor()) return browserRetryAccessor.value
  }

  /** @param {object} metadata */
  function selectBrowserRetryMetadata (metadata) {
    if (metadata.raw === unwrapBrowserRetries(peekBrowserRetries())) {
      browserRetries = metadata.native
      browserRetrySelection = metadata
      hasBrowserRetries = true
    }
  }

  /** @param {object} metadata */
  function reconcileBrowserRetryMetadata (metadata) {
    initializeBrowserRetryMetadata(metadata)
    for (const key of Object.keys(metadata.raw)) {
      const property = Object.getOwnPropertyDescriptor(metadata.raw, key)
      const child = property && 'value' in property && metadata.children.get(unwrapBrowserRetries(property.value))
      if (!child) continue
      refreshBrowserRetryChild(metadata, child)
      if (hasSuiteConfig) metadata.native = updateBrowserRetryPath(metadata.native, [key], child.native, false)
      metadata.observed[key] = snapshotBrowserRetries(child.raw)
    }
    if (!hasSuiteConfig) {
      if (!browserRetriesEqual(metadata.observed, metadata.raw)) {
        const raw = snapshotBrowserRetries(metadata.raw)
        metadata.writes.push({ raw, observed: snapshotBrowserRetries(metadata.observed) })
        metadata.observed = snapshotBrowserRetries(raw)
      }
      return
    }
    const changed = !browserRetriesEqual(metadata.observed, metadata.raw)
    metadata.native = overlayBrowserRetries(metadata.native, metadata.observed, metadata.raw)
    metadata.observed = snapshotBrowserRetries(metadata.raw)
    if (changed) selectBrowserRetryMetadata(metadata)
    if (browserRetrySelection === metadata) browserRetries = metadata.native
  }

  function ownsNestedPath (root, path, target) {
    let current = root
    for (const key of path) {
      if (!current || typeof current !== 'object') return false
      const property = browserRetryDescriptor(current, key)
      if (!property || !('value' in property)) return false
      current = unwrapBrowserRetries(property.value)
    }
    return current === target
  }

  /**
   * @param {object} target
   * @param {string|symbol} key
   * @param {unknown} value
   */
  function isSameBrowserObjectValue (target, key, value) {
    const raw = unwrapBrowserRetries(value)
    const previous = Object.getOwnPropertyDescriptor(target, key)
    return raw !== null && typeof raw === 'object' && previous &&
      'value' in previous && raw === unwrapBrowserRetries(previous.value)
  }

  function observeBrowserRetries (raw) {
    raw = unwrapBrowserRetries(raw)
    if (!raw || typeof raw !== 'object') return raw
    if (browserRetryObjects.has(raw)) return browserRetryObjects.get(raw).proxy
    const test = Cypress.state('test')
    const applied = test && test._testConfig && test._testConfig.applied
    // Native config cloning also uses this getter while applying/restoring overrides.
    // Explicit root writes already carry native intent and take priority over declarations.
    const overrides = (!hasBrowserRetries || browserRetries !== raw) &&
      (applied === 'complete' || Cypress.state('duringUserTestExecution')) && getNativeRetryOverrides(test)
    const metadata = {
      raw,
      initial: snapshotBrowserRetries(raw),
      observed: snapshotBrowserRetries(raw),
      reconcileOnRead: false,
      native: snapshotBrowserRetries(
        overrides ? overrides.retries : hasBrowserRetries ? browserRetries : originalRetries
      ),
      nativeReady: Boolean(overrides) || hasSuiteConfig || hasBrowserRetries,
      writes: [],
      children: new WeakMap(),
      pendingChildren: [],
    }
    for (const key of Object.keys(raw)) {
      const property = Object.getOwnPropertyDescriptor(raw, key)
      if (property && 'value' in property) rememberBrowserRetryChild(metadata, key, property.value, false)
    }
    const proxies = new WeakMap()
    function wrap (value, path) {
      value = unwrapBrowserRetries(value)
      if (!value || typeof value !== 'object') return value
      if (proxies.has(value)) return proxies.get(value)
      const child = path.length === 1 && rememberBrowserRetryChild(metadata, path[0], value, false)
      const proxy = new Proxy(value, {
        getOwnPropertyDescriptor (target, key) {
          const property = Reflect.getOwnPropertyDescriptor(target, key)
          if (property && 'value' in property && property.value && typeof property.value === 'object' &&
            ownsNestedPath(metadata.raw, path, target)) metadata.reconcileOnRead = true
          return property
        },
        get (target, key) {
          const result = Reflect.get(target, key)
          if (computingNativeRetries && !path.length && key === 'experimentalStrategy') {
            nativeRetryExperimental = Boolean(result)
          }
          const property = Object.getOwnPropertyDescriptor(target, key)
          if (property && !property.configurable && !property.writable && 'value' in property) {
            if (result && typeof result === 'object' && ownsNestedPath(metadata.raw, path, target)) {
              metadata.reconcileOnRead = true
            }
            return result
          }
          return wrap(result, [...path, key])
        },
        set (target, key, value) {
          const sameObject = isSameBrowserObjectValue(target, key, value)
          const previous = !path.length && Object.getOwnPropertyDescriptor(target, key)
          const previousChild = previous && 'value' in previous &&
            metadata.children.get(unwrapBrowserRetries(previous.value))
          if (previousChild) refreshBrowserRetryChild(metadata, previousChild)
          const result = Reflect.set(target, key, unwrapBrowserRetries(value))
          if (result && child) {
            if (sameObject) refreshBrowserRetryChild(metadata, child)
            else recordBrowserRetryChild(metadata, child, key, value, false)
          }
          if (result && ownsNestedPath(metadata.raw, path, target)) {
            if (sameObject) {
              metadata.reconcileOnRead = true
              reconcileBrowserRetryMetadata(metadata)
            } else {
              const restored = !path.length && captureBrowserRetryChild(metadata, key, value)
              recordBrowserRetryPath(metadata, [...path, key], value, false, restored)
            }
          }
          return result
        },
        defineProperty (target, key, descriptor) {
          const hasValue = 'value' in descriptor
          const sameObject = hasValue && isSameBrowserObjectValue(target, key, descriptor.value)
          const previous = !path.length && hasValue && Object.getOwnPropertyDescriptor(target, key)
          const previousChild = previous && 'value' in previous &&
            metadata.children.get(unwrapBrowserRetries(previous.value))
          if (previousChild) refreshBrowserRetryChild(metadata, previousChild)
          const result = Reflect.defineProperty(target, key, descriptor)
          const property = result && Object.getOwnPropertyDescriptor(target, key)
          if (property && !('value' in property)) {
            metadata.reconcileOnRead = true
            return result
          }
          if (result && child) {
            if (hasValue && !sameObject) recordBrowserRetryChild(metadata, child, key, descriptor.value, false)
            else refreshBrowserRetryChild(metadata, child)
          }
          if (result && ownsNestedPath(metadata.raw, path, target)) {
            if (hasValue && !sameObject) {
              const restored = !path.length && captureBrowserRetryChild(metadata, key, descriptor.value)
              recordBrowserRetryPath(metadata, [...path, key], descriptor.value, false, restored)
            } else {
              metadata.reconcileOnRead = true
              reconcileBrowserRetryMetadata(metadata)
            }
          }
          return result
        },
        deleteProperty (target, key) {
          const result = Reflect.deleteProperty(target, key)
          if (result && child) recordBrowserRetryChild(metadata, child, key, undefined, true)
          if (result && ownsNestedPath(metadata.raw, path, target)) {
            recordBrowserRetryPath(metadata, [...path, key], undefined, true)
          }
          return result
        },
      })
      proxies.set(value, proxy)
      browserRetryTargets.set(proxy, value)
      return proxy
    }
    metadata.proxy = wrap(raw, [])
    browserRetryObjects.set(raw, metadata)
    browserRetryObjects.set(metadata.proxy, metadata)
    return metadata.proxy
  }

  // New root values are explicit native configuration. Reusing the same observed
  // object preserves its field provenance, including through Cypress restoration.
  function recordBrowserRetryReplacement (retries, previous) {
    retries = unwrapBrowserRetries(retries)
    const test = Cypress.state('test')
    const applied = test && test._testConfig && test._testConfig.applied
    if (applied === 'restoring') {
      const metadata = retries && typeof retries === 'object' && browserRetryObjects.get(retries)
      if (metadata) reconcileBrowserRetryMetadata(metadata)
      browserRetries = metadata ? metadata.native : overlayBrowserRetries(originalRetries, configuredRetries, retries)
      browserRetrySelection = metadata || undefined
      hasBrowserRetries = true
    } else if (!applied || applied === 'complete' || Cypress.state('duringUserTestExecution')) {
      if (retries && typeof retries === 'object' && retries === unwrapBrowserRetries(previous)) return
      const metadata = retries && typeof retries === 'object' && browserRetryObjects.get(retries)
      if (metadata) reconcileBrowserRetryMetadata(metadata)
      browserRetrySelection = metadata || undefined
      browserRetries = metadata ? metadata.native : retries
      hasBrowserRetries = true
    }
  }

  /** @param {object|number|undefined} value */
  function observeLockedBrowserRetries (value) {
    observeBrowserRetries(value)
    const metadata = value && typeof value === 'object' && browserRetryObjects.get(unwrapBrowserRetries(value))
    if (metadata) metadata.reconcileOnRead = true
  }

  // An accessor's value is native intent, but defining or inspecting it must not run its getter.
  function getBrowserRetryAccessor () {
    if (!browserRetryAccessor) return
    const property = Object.getOwnPropertyDescriptor(browserRetryAccessor.state, 'retries')
    if (property && !('value' in property) && property.get === browserRetryAccessor.get &&
      property.set === browserRetryAccessor.set) return property
    browserRetryAccessor = undefined
  }

  function recordBrowserRetryAccessorRead (value) {
    if (computingNativeRetries) nativeRetryValue = value
    if (!getBrowserRetryAccessor()) return
    browserRetryAccessor.value = value
    const raw = unwrapBrowserRetries(value)
    const metadata = raw && typeof raw === 'object' && browserRetryObjects.get(raw)
    browserRetrySelection = metadata || undefined
    browserRetries = metadata ? metadata.native : raw
    hasBrowserRetries = true
  }

  function observeBrowserConfig (state) {
    if (browserConfigStates.has(state)) return browserConfigStates.get(state)
    const proxy = new Proxy(state, {
      getOwnPropertyDescriptor (target, key) {
        const property = Reflect.getOwnPropertyDescriptor(target, key)
        if (key === 'retries' && property && 'value' in property) observeLockedBrowserRetries(property.value)
        return property
      },
      get (target, key) {
        const value = Reflect.get(target, key)
        const property = Object.getOwnPropertyDescriptor(target, key)
        if (key === 'retries') recordBrowserRetryAccessorRead(value)
        if (property && !property.configurable && !property.writable && 'value' in property) {
          if (key === 'retries') observeLockedBrowserRetries(value)
          return value
        }
        return key === 'retries' ? observeBrowserRetries(value) : value
      },
      set (target, key, value) {
        const previousProperty = Object.getOwnPropertyDescriptor(target, key)
        const previous = previousProperty && previousProperty.value
        const result = Reflect.set(target, key, key === 'retries' ? unwrapBrowserRetries(value) : value)
        if (result && key === 'retries') recordBrowserRetryReplacement(value, previous)
        return result
      },
      defineProperty (target, key, descriptor) {
        const hasValue = 'value' in descriptor
        const previousProperty = key === 'retries' && hasValue && Object.getOwnPropertyDescriptor(target, key)
        const previous = previousProperty && previousProperty.value
        const result = Reflect.defineProperty(target, key, descriptor)
        if (result && key === 'retries') {
          if (hasValue) recordBrowserRetryReplacement(descriptor.value, previous)
          const property = Object.getOwnPropertyDescriptor(target, key)
          browserRetryAccessor = property && !('value' in property)
            ? { state: target, get: property.get, set: property.set }
            : undefined
          if (property && !property.configurable && !property.writable && 'value' in property) {
            observeLockedBrowserRetries(property.value)
          }
        }
        return result
      },
      deleteProperty (target, key) {
        const previousProperty = Object.getOwnPropertyDescriptor(target, key)
        const previous = previousProperty && previousProperty.value
        const result = Reflect.deleteProperty(target, key)
        if (result && key === 'retries') recordBrowserRetryReplacement(undefined, previous)
        return result
      },
    })
    browserConfigStates.set(state, proxy)
    return proxy
  }

  function hasNativeRetryAccessor () {
    const state = cypressConfig.call(Cypress)
    const root = browserRetryDescriptor(state, 'retries')
    if (!root) return false
    if (!('value' in root)) return true
    const retries = unwrapBrowserRetries(root.value)
    if (!retries || typeof retries !== 'object') return false
    const interactive = browserRetryDescriptor(state, 'isInteractive')
    return hasNativeRetryValueAccessor(retries, interactive && interactive.value)
  }

  function hasNativeRetryValueAccessor (retries, interactive) {
    const mode = browserRetryDescriptor(retries, interactive ? 'openMode' : 'runMode')
    if (mode && !('value' in mode)) return true
    if (!mode || mode.value !== true) return false
    const strategy = browserRetryDescriptor(retries, 'experimentalStrategy')
    if (strategy && !('value' in strategy)) return true
    if (!strategy || !strategy.value) return false
    const options = browserRetryDescriptor(retries, 'experimentalOptions')
    if (options && !('value' in options)) return true
    const maximum = options && options.value && browserRetryDescriptor(options.value, 'maxRetries')
    return Boolean(maximum && !('value' in maximum))
  }

  if (typeof Cypress.getTestRetries === 'function') {
    const getTestRetries = Cypress.getTestRetries
    Cypress.getTestRetries = Object.assign(function () {
      const accessor = hasNativeRetryAccessor()
      nativeRetryValue = undefined
      nativeRetryExperimental = undefined
      computingNativeRetries = true
      let retries
      try {
        retries = Reflect.apply(getTestRetries, this, arguments)
      } finally {
        computingNativeRetries = false
      }
      const value = unwrapBrowserRetries(nativeRetryValue)
      const metadata = value && typeof value === 'object' && browserRetryObjects.get(value)
      const state = cypressConfig.call(Cypress)
      const interactive = browserRetryDescriptor(state, 'isInteractive')
      const knownRoot = metadata && !hasNativeRetryValueAccessor(value, interactive && interactive.value)
      const strategy = value && typeof value === 'object' && browserRetryDescriptor(value, 'experimentalStrategy')
      const experimental = nativeRetryExperimental === undefined
        ? Boolean(strategy && 'value' in strategy && strategy.value)
        : nativeRetryExperimental
      const test = Cypress.state('test')
      if (test && typeof test === 'object') {
        nativeAccessorBudgets.set(test, { accessor, retries, metadata: knownRoot && metadata, experimental })
      }
      return retries
    }, getTestRetries)
  }

  Cypress.config = Object.assign(function (key, value) {
    const objectConfig = typeof key === 'object' && key !== null
    let objectRetries = false
    if (objectConfig) {
      // Native _.extend handles enumerable own/inherited string keys without reading symbols.
      for (const name in key) {
        if (name === 'retries') objectRetries = true
      }
    }
    const retries = !objectConfig && key === 'retries' && arguments.length > 1 ? value : undefined
    const previous = (!objectRetries && retries === undefined) || getBrowserRetryAccessor()
      ? undefined
      : cypressConfig.call(this, 'retries')
    const args = [...arguments]
    if (retries !== undefined && unwrapBrowserRetries(retries) !== retries) args[1] = unwrapBrowserRetries(retries)
    // Delegate the original object so validation and assignment retain native getter evaluation semantics.
    const result = cypressConfig.apply(this, args)
    if (objectRetries) {
      const property = Object.getOwnPropertyDescriptor(cypressConfig.call(this), 'retries')
      if (property && 'value' in property) recordBrowserRetryReplacement(property.value, previous)
    } else if (retries !== undefined) recordBrowserRetryReplacement(retries, previous)
    if (arguments.length === 0) return observeBrowserConfig(result)
    if (key === 'retries' && arguments.length === 1) recordBrowserRetryAccessorRead(result)
    return key === 'retries' && arguments.length === 1 ? observeBrowserRetries(result) : result
  }, cypressConfig)

  /** @param {number|object|undefined} configured */
  function nativeRetryCount (configured) {
    if (typeof configured === 'number' || configured == null) return configured
    const retries = configured[isTextTerminal ? 'runMode' : 'openMode']
    return retries === true
      ? configured.experimentalOptions && configured.experimentalOptions.maxRetries
      : retries === false ? 0 : retries
  }

  /** @param {object} test */
  function getTestAnnotations (test) {
    return test._ddTestAnnotations || (test.fn && test.fn[annotationsKey]) || emptyAnnotations
  }

  /** @returns {object[]} Declaration metadata, including tests whose setup never executes. */
  function getTestDeclarations () {
    const testAnnotations = []
    Cypress.mocha.getRootSuite().eachTest(test => {
      const annotations = getTestAnnotations(test)
      testAnnotations.push({
        testId: test.id,
        testName: test.fullTitle(),
        testItTitle: test.title,
        testSourceLine: test.invocationDetails && test.invocationDetails.line,
        testSourceColumn: test.invocationDetails && test.invocationDetails.column,
        pending: test.isPending && test.isPending() || undefined,
        mustFail: annotations.mustFail,
        noAutoRetry: annotations.noAutoRetry,
      })
    })
    return testAnnotations
  }

  let pendingSuiteDeclarationDepth = 0
  const testDeclarationProxies = new WeakMap()

  function captureTestDeclaration (target, receiver, args) {
    // Cypress 6 uses a browser without Array.prototype.at.
    // eslint-disable-next-line unicorn/prefer-at
    const callback = args[args.length - 1]
    const test = Reflect.apply(target, receiver, args)
    if (test && typeof callback === 'function' && callback[annotationsKey]) {
      const { mustFail, noAutoRetry } = callback[annotationsKey]
      test._ddTestAnnotations = { mustFail, noAutoRetry }
    }
    return test
  }

  /**
   * @param {Function} declaration
   * @param {boolean} [alwaysCapture]
   */
  function wrapTestDeclaration (declaration, alwaysCapture = false) {
    if (testDeclarationProxies.has(declaration)) {
      const existing = testDeclarationProxies.get(declaration)
      if (alwaysCapture) existing.alwaysCapture = true
      return existing.proxy
    }
    const state = { alwaysCapture }
    state.proxy = new Proxy(declaration, {
      // Outside pending declarations, the intrinsic handler contributes no JavaScript
      // wrapper frame to Cypress's native callsite stack. Aliases retain this same proxy.
      get apply () {
        return state.alwaysCapture || pendingSuiteDeclarationDepth > 0 ? captureTestDeclaration : Reflect.apply
      },
      get (target, key, receiver) {
        const value = Reflect.get(target, key, receiver)
        const property = Object.getOwnPropertyDescriptor(target, key)
        if (property && !property.configurable && !property.writable && 'value' in property) return value
        return (key === 'skip' || key === 'only') && typeof value === 'function'
          ? wrapTestDeclaration(value, key === 'skip' || state.alwaysCapture)
          : value
      },
    })
    testDeclarationProxies.set(declaration, state)
    return state.proxy
  }

  // Observe every executable declaration identity, including aliases captured before
  // entering a pending suite, while preserving native callsites during normal execution.
  for (const name of ['it', 'specify', 'xit', 'xspecify']) {
    const declaration = globalThis[name]
    if (typeof declaration === 'function') {
      globalThis[name] = wrapTestDeclaration(declaration, name === 'xit' || name === 'xspecify')
    }
  }

  /** @param {Function} declaration */
  function wrapSkippedSuiteDeclaration (declaration) {
    return function () {
      pendingSuiteDeclarationDepth++
      try {
        return declaration.apply(this, arguments)
      } finally {
        pendingSuiteDeclarationDepth--
      }
    }
  }

  for (const name of ['describe', 'context', 'xdescribe', 'xcontext']) {
    const declareSuite = globalThis[name]
    if (typeof declareSuite !== 'function') continue
    if (name === 'xdescribe' || name === 'xcontext') {
      globalThis[name] = wrapSkippedSuiteDeclaration(declareSuite)
    } else if (typeof declareSuite.skip === 'function') {
      declareSuite.skip = wrapSkippedSuiteDeclaration(declareSuite.skip)
    }
  }

  /** @param {object} test */
  function getNativeRetryBudget (test) {
    const computed = nativeAccessorBudgets.get(test)
    if (computed && computed.accessor) {
      if (computed.metadata) {
        reconcileBrowserRetryMetadata(computed.metadata)
        const retries = nativeRetryCount(computed.metadata.native)
        return Number.isSafeInteger(retries) ? retries : 0
      }
      return Number.isSafeInteger(computed.retries) ? computed.retries : 0
    }
    if (!computed && typeof Cypress.getTestRetries === 'function' && hasNativeRetryAccessor()) {
      // Future runnables are provisional until Cypress computes their actual accessor budget.
      return Number.isSafeInteger(test._retries) ? test._retries : frameworkRetries
    }
    const accessor = getBrowserRetryAccessor()
    const accessorValue = accessor && cypressConfig.call(Cypress, 'retries')
    if (accessor) recordBrowserRetryAccessorRead(accessorValue)
    const overrides = getNativeRetryOverrides(test)
    let metadata = browserRetrySelection
    if (!metadata) {
      const current = unwrapBrowserRetries(accessor ? accessorValue : cypressConfig.call(Cypress, 'retries'))
      const observed = current && typeof current === 'object' && browserRetryObjects.get(current)
      if (observed && observed.reconcileOnRead) metadata = observed
    }
    if (metadata) reconcileBrowserRetryMetadata(metadata)
    // A getter-only root rejects Cypress's declaration writes, so its current value remains authoritative.
    const retries = accessor && !accessor.set
      ? nativeRetryCount(browserRetries)
      : overrides
        ? nativeRetryCount(overrides.retries)
        : metadata
          ? nativeRetryCount(metadata.native)
          : hasBrowserRetries ? nativeRetryCount(browserRetries) : frameworkRetries
    return Number.isSafeInteger(retries) ? retries : 0
  }

  // Observation must precede user support, while manual lifecycle hooks retain the
  // registration point chosen by the public support entry.
  let lifecycleHooksInstalled = false
  function installLifecycleHooks () {
    if (lifecycleHooksInstalled) return
    lifecycleHooksInstalled = true
    let rumFlushWaitMillis = 500
    let rumTestExecutionIdCookieName

    let isEarlyFlakeDetectionEnabled = false
    let isKnownTestsEnabled = false
    let knownTestsForSuite = []
    let earlyFlakeDetectionSchedulingRetryCount = 0
    let isTestManagementEnabled = false
    let testManagementAttemptToFixRetries = 0
    let testManagementTests = {}
    let isImpactedTestsEnabled = false
    let testImpactById
    let isTestIsolationEnabled = false
    let isDynamicAtrEnabled = false
    let shouldCollectCoverage = false
    let useStatementCoverage = false
    let hasWarnedMissingBeforeEachTaskResult = false
    let hasWarnedMissingBeforeEachRetryResult = false
    // Array of test names that have been retried and the reason
    const retryReasonsByTestName = new Map()
    // Dynamic ATR computes the selected budget after the first attempt. Keep that result
    // in browser state and apply it when Cypress starts the retry runnable.
    const dynamicAtrRetryCountByTest = new Map()
    // Track test errors suppressed by test management so we can still report them to Datadog.
    const suppressedTestFailures = new Map()

    // A shared app can load once in before(), before any test-scoped cy.on listener exists.
    let originalWindow
    let coverageSnapshot
    Cypress.on('window:load', (win) => {
      originalWindow = win
      coverageSnapshot = undefined
    })

    // User beforeEach hooks can run after ours. Observe resets before the test has a
    // chance to bring the counters back to their previous values.
    Cypress.on('runnable:after:run:async', (attributes, runnable) => {
      if (!coverageSnapshot || runnable.type !== 'hook' || runnable.hookName !== 'before each') return
      const test = runnable.ctx && runnable.ctx.currentTest
      if (!test || test._ddShouldDiscard) return
      try {
        for (const [filename, prior] of coverageSnapshot.files) {
          for (const id of Object.keys(prior.indices)) {
            if (prior.counters[id] < prior.hits[prior.indices[id]]) {
              coverageSnapshot.files.delete(filename)
              break
            }
          }
        }
      } catch {
        // The previous application window may no longer be accessible.
        coverageSnapshot = undefined
      }
    })

    let currentTestCommands = []
    const commandStartTimes = new Map()
    const INTERNAL_CYPRESS_COMMANDS = new Set(['wrap', 'then', 'noop'])

    Cypress.on('command:start', (command) => {
      commandStartTimes.set(command.get('id'), { startTime: Date.now(), name: command.get('name') })
    })

    Cypress.on('command:end', (command) => {
      const id = command.get('id')
      const entry = commandStartTimes.get(id)
      commandStartTimes.delete(id)

      const name = command.get('name')
      const args = command.get('args')
      if (name === 'task' && args && typeof args[0] === 'string' && args[0].startsWith('dd:')) {
        return
      }
      if (INTERNAL_CYPRESS_COMMANDS.has(name) || entry == null) {
        return
      }
      const err = command.get('err')
      currentTestCommands.push({
        name,
        startTime: entry.startTime,
        endTime: Date.now(),
        // Serialize the error to a plain object so it survives cy.task JSON transport.
        error: err ? { message: err.message, stack: err.stack, name: err.name } : null,
      })
    })

    function isNewTest (test) {
      // If for whatever reason the worker does not receive valid known tests, we don't consider it as new
      if (!Array.isArray(knownTestsForSuite)) {
        return false
      }
      return !knownTestsForSuite.includes(test.fullTitle())
    }

    function getTestProperties (testName) {
      // TODO: Use optional chaining when dd-trace@5 is EoL. Until then, this file needs to support Node.js 16.
      const properties = testManagementTests[testName] && testManagementTests[testName].properties || {}

      const { attempt_to_fix: isAttemptToFix, disabled: isDisabled, quarantined: isQuarantined } = properties

      return { isAttemptToFix, isDisabled, isQuarantined }
    }

    /**
     * @param {object} test
     * @returns {Cypress.Chainable<{ traceId?: string, shouldSkip?: boolean, shouldDiscard?: boolean }>}
     */
    function runBeforeEachTask (test) {
      return cy.task('dd:beforeEach', test).then((taskResult) => {
        if (taskResult !== undefined && taskResult !== null) {
          return taskResult
        }

        if (!hasWarnedMissingBeforeEachTaskResult) {
          hasWarnedMissingBeforeEachTaskResult = true
          warnMissingBeforeEachTaskResult('Datadog Cypress dd:beforeEach task returned no result. Retrying once.')
        }

        return cy.task('dd:beforeEach', test).then((retryTaskResult) => {
          if (retryTaskResult !== undefined && retryTaskResult !== null) {
            return retryTaskResult
          }

          if (!hasWarnedMissingBeforeEachRetryResult) {
            hasWarnedMissingBeforeEachRetryResult = true
            warnMissingBeforeEachTaskResult(
              'Datadog Cypress dd:beforeEach task returned no result after retry. Continuing with an empty task result.'
            )
          }

          return {}
        })
      })
    }

    /**
     * @param {string} message
     * @param {unknown} error
     * @returns {false}
     */
    function logRumCorrelationCookieError (message, error) {
      try {
        Cypress.log({
          name: 'dd-trace',
          message,
          consoleProps: () => ({ Error: error }),
        })
      } catch (loggingError) {
        // eslint-disable-next-line no-console
        console.error(message, error, loggingError)
      }
      return false
    }

    /**
     * @param {unknown} error
     * @returns {false}
     */
    function handleRumCorrelationCookieError (error) {
      return logRumCorrelationCookieError('Could not set the RUM correlation cookie', error)
    }

    /**
     * @param {unknown} error
     * @returns {false}
     */
    function handleRumCorrelationCookieCleanupError (error) {
      return logRumCorrelationCookieError('Could not clear the previous RUM correlation cookie', error)
    }

    /**
     * @param {string} traceId
     * @returns {Promise<boolean>}
     */
    function setRumCorrelationCookie (traceId) {
      if (typeof cy.now !== 'function') {
        return Cypress.Promise.resolve(handleRumCorrelationCookieError(new Error('Cypress cy.now is not available')))
      }

      let clearCookiePromise = Cypress.Promise.resolve()
      if (!isTestIsolationEnabled) {
        clearCookiePromise = Cypress.Promise.try(() => {
          return cy.now('clearCookie', rumTestExecutionIdCookieName, { log: false })
        }).then(undefined, handleRumCorrelationCookieCleanupError)
      }

      return clearCookiePromise.then(() => {
        return Cypress.Promise.try(() => {
          return cy.now('setCookie', rumTestExecutionIdCookieName, traceId, { log: false })
        })
      }).then(() => true, handleRumCorrelationCookieError)
    }

    /**
     * @param {boolean} isCookieSet
     */
    function restartRumSession (isCookieSet) {
      if (!isCookieSet || isTestIsolationEnabled || !originalWindow) {
        return
      }

      const rum = safeGetRum(originalWindow)
      if (rum) {
        try {
          const evt = new originalWindow.MouseEvent('click', { bubbles: true, cancelable: true })
          // The browser-sdk addEventListener wrapper filters out untrusted synthetic events
          // unless __ddIsTrusted is set. Set it so the click triggers expandOrRenewSession().
          // See: https://github.com/DataDog/browser-sdk/blob/v6.27.1/packages/core/src/browser/addEventListener.ts#L119
          Object.defineProperty(evt, '__ddIsTrusted', { value: true })
          originalWindow.dispatchEvent(evt)
        } catch {}
        if (rum.startView) {
          rum.startView()
        }
      }
    }

    // Catch test failures for quarantined tests and suppress them
    // By not re-throwing the error, Cypress marks the test as passed
    // This allows quarantined tests to run but not affect the exit code
    Cypress.on('fail', (err, runnable) => {
      // For commands that time out, command:end may never fire.
      // Finalize any in-flight commands so their step spans carry the error.
      const hadInFlightCommands = commandStartTimes.size > 0
      for (const [, { startTime, name }] of commandStartTimes) {
        if (INTERNAL_CYPRESS_COMMANDS.has(name)) continue
        currentTestCommands.push({
          name,
          startTime,
          endTime: Date.now(),
          error: { message: err.message, stack: err.stack, name: err.name },
        })
      }
      commandStartTimes.clear()

      // If command:end fired for all commands (none in-flight) but the last command
      // has no error, it means command:end fired before the error was attached to it.
      if (!hadInFlightCommands && currentTestCommands.length > 0) {
        // We have to support very old cypress versions in v5
        // eslint-disable-next-line unicorn/prefer-at
        const lastCommand = currentTestCommands[currentTestCommands.length - 1]
        if (!lastCommand.error) {
          lastCommand.error = { message: err.message, stack: err.stack, name: err.name }
        }
      }

      if (!isTestManagementEnabled) {
        throw err
      }

      const testName = runnable.fullTitle()
      const annotations = getTestAnnotations(runnable)
      const properties = getTestProperties(testName)
      const isAttemptToFix = properties.isAttemptToFix && !annotations.noAutoRetry
      const isQuarantined = properties.isQuarantined && !annotations.mustFail
      const isDisabled = properties.isDisabled && !annotations.mustFail

      // Suppress failures for quarantined or disabled tests so they don't affect the exit code.
      // Attempt-to-fix ignores quarantine/disabled suppression and keeps the normal framework result.
      if (!isAttemptToFix && (isQuarantined || isDisabled)) {
        suppressedTestFailures.set(testName, { error: err, isQuarantined, isDisabled })
        return
      }

      throw err
    })

    function shouldDisableFrameworkRetries (test) {
      return test && (
        test._ddIsAttemptToFix ||
        (isTestIsolationEnabled &&
          isEarlyFlakeDetectionEnabled &&
          (test._ddIsNew || test._ddIsModified))
      )
    }

    const oldRunTests = Cypress.mocha.getRunner().runTests
    Cypress.mocha.getRunner().runTests = function (suite, fn) {
      if (!isKnownTestsEnabled && !isTestManagementEnabled && !isImpactedTestsEnabled) {
        return oldRunTests.apply(this, arguments)
      }
      // We copy the tests array and add retries to it, then assign it back to suite.tests
      // to avoid modifying the array while iterating over it
      const runner = this
      const originalTests = [...suite.tests]
      const executionEntries = []
      let hasAttemptToFixWithRetries = false

      for (let testIndex = 0; testIndex < originalTests.length; testIndex++) {
        const test = originalTests[testIndex]
        const testName = test.fullTitle()
        const { isAttemptToFix } = getTestProperties(testName)
        const isSkipped = test.isPending()

        const annotations = getTestAnnotations(test)
        const isAtemptToFix = isTestManagementEnabled && isAttemptToFix && !isSkipped && !annotations.noAutoRetry
        const isModified = isImpactedTestsEnabled && Boolean(testImpactById) && testImpactById[test.id] !== false
        const isNew = isKnownTestsEnabled && !isSkipped && isNewTest(test)

        // We want is_modified and is_new regardless of the retry reason
        if (isModified) {
          test._ddIsModified = true
        }
        if (isNew) {
          test._ddIsNew = true
        }

        if (!isTestIsolationEnabled || annotations.noAutoRetry) {
          executionEntries.push({ test })
          continue
        }

        // Then add retries right after it
        let retryMessage = ''
        if (isAtemptToFix) {
          const attemptToFixState = { hasFailed: false, failedError: undefined }
          test._ddIsAttemptToFix = true
          test._ddAttemptToFixState = attemptToFixState
          disableFrameworkRetries(test)
          if (testManagementAttemptToFixRetries > 0) {
            hasAttemptToFixWithRetries = true
            retryMessage = 'because it is an attempt to fix'
          }
          executionEntries.push({
            test,
            isAttemptToFix: true,
            attemptToFixState,
            maxRetries: testManagementAttemptToFixRetries,
          })
        } else if (isModified && isEarlyFlakeDetectionEnabled) {
          disableFrameworkRetries(test)
          retryMessage = 'to detect flakes because it is modified'
          const retriedTests = getRetriedTests(test, earlyFlakeDetectionSchedulingRetryCount, [
            '_ddIsModified',
            '_ddIsEfdRetry',
            isKnownTestsEnabled && isNewTest(test) && '_ddIsNew',
          ])
          executionEntries.push({ test, retriedTests })
        } else if (isNew && isEarlyFlakeDetectionEnabled) {
          disableFrameworkRetries(test)
          retryMessage = 'to detect flakes because it is new'
          const retriedTests = getRetriedTests(
            test,
            earlyFlakeDetectionSchedulingRetryCount,
            ['_ddIsNew', '_ddIsEfdRetry']
          )
          executionEntries.push({ test, retriedTests })
        } else {
          executionEntries.push({ test })
        }

        if (retryMessage) {
          retryReasonsByTestName.set(testName, retryMessage)
        }
      }

      const suiteTests = []
      for (const entry of executionEntries) {
        suiteTests.push(entry.test)
        if (entry.retriedTests) {
          suiteTests.push(...entry.retriedTests)
        }
      }
      suite.tests = suiteTests

      if (!hasAttemptToFixWithRetries) {
        return oldRunTests.apply(runner, [suite, fn])
      }

      // Preserve complete suite membership on suite.tests so Cypress's afterEach/eachTest
      // last-sibling check stays accurate while executing one batch or attempt at a time.
      const runBatch = (batch, onDone) => {
        const currentTests = suite.tests
        let consumed = false
        Object.defineProperty(currentTests, 'slice', {
          configurable: true,
          writable: true,
          value (...sliceArgs) {
            delete currentTests.slice
            consumed = true
            if (sliceArgs.length === 0) {
              return [...batch]
            }
            return Array.prototype.slice.apply(currentTests, sliceArgs)
          },
        })
        try {
          return oldRunTests.call(runner, suite, onDone)
        } finally {
          if (!consumed) {
            delete currentTests.slice
          }
        }
      }

      const removeFromSuiteTests = (testToRemove) => {
        const index = suiteTests.indexOf(testToRemove)
        if (index !== -1) {
          suiteTests.splice(index, 1)
        }
      }

      const insertAfterInSuiteTests = (anchorTest, testToInsert) => {
        const index = suiteTests.indexOf(anchorTest)
        if (index === -1) {
          suiteTests.push(testToInsert)
        } else {
          suiteTests.splice(index + 1, 0, testToInsert)
        }
      }

      // Schedule each Attempt to Fix retry only after the previous execution passes so
      // retries stop immediately on the first failure without running extra clones.
      let entryIndex = 0

      const finishSuite = (errSuite) => {
        return fn(errSuite)
      }

      const runNextEntry = (errSuite) => {
        if (errSuite) {
          return finishSuite(errSuite)
        }
        if ((runner.failures && suite._bail) || runner._abort || entryIndex >= executionEntries.length) {
          return finishSuite()
        }

        const entry = executionEntries[entryIndex++]
        if (!entry.isAttemptToFix || entry.maxRetries <= 0) {
          const batch = entry.retriedTests ? [entry.test, ...entry.retriedTests] : [entry.test]
          return runBatch(batch, runNextEntry)
        }

        let retriesRun = 0
        const runAttempt = (attemptTest) => {
          let pendingNextClone
          if (retriesRun < entry.maxRetries) {
            pendingNextClone = getRetriedTests(entry.test, 1, ['_ddIsAttemptToFix'])[0]
            pendingNextClone._ddAttemptToFixState = entry.attemptToFixState
            insertAfterInSuiteTests(attemptTest, pendingNextClone)
          }

          const cancelPendingClone = () => {
            if (pendingNextClone) {
              removeFromSuiteTests(pendingNextClone)
            }
          }

          const onAttemptFail = (runnable) => {
            if (runnable === attemptTest || (runnable && runnable.type === 'hook' && runner.test === attemptTest)) {
              cancelPendingClone()
            }
          }

          const onAttemptPending = (pendingTest) => {
            if (pendingTest === attemptTest) {
              cancelPendingClone()
            }
          }

          const cleanupListeners = () => {
            if (typeof runner.removeListener === 'function') {
              runner.removeListener('fail', onAttemptFail)
              runner.removeListener('pending', onAttemptPending)
            }
          }

          if (pendingNextClone && typeof runner.on === 'function') {
            runner.on('fail', onAttemptFail)
            runner.on('pending', onAttemptPending)
          }

          return runBatch([attemptTest], (attemptErrSuite) => {
            cleanupListeners()
            if (attemptErrSuite) {
              cancelPendingClone()
              return finishSuite(attemptErrSuite)
            }
            if ((runner.failures && suite._bail) || runner._abort) {
              cancelPendingClone()
              return finishSuite()
            }
            if (
              attemptTest.state === 'passed' &&
              !entry.attemptToFixState.hasFailed &&
              pendingNextClone &&
              retriesRun < entry.maxRetries
            ) {
              retriesRun++
              return runAttempt(pendingNextClone)
            }
            cancelPendingClone()
            return runNextEntry()
          })
        }

        return runAttempt(entry.test)
      }

      return runNextEntry()
    }

    /**
     * @param {{ id: string }} test
     */
    function getDynamicAtrTestKey (test) {
      // Cypress preserves the runnable ID when cloning a retry, including across browser reloads.
      return `${Cypress.mocha.getRootSuite().file}\0${test.id}`
    }

    /**
     * @param {{ id: string, _retries: number }} test
     */
    function configureTestRetries (test) {
      if (hasSuiteConfig && getTestAnnotations(test).noAutoRetry) {
        // Restore developer configuration after the plugin's global ATR configuration.
        // Read the nearest test/suite override before or after Cypress resolves it.
        test._retries = getNativeRetryBudget(test)
        // Cypress resolves local retries after this event; the support hook reapplies this value.
        return
      }
      if (shouldDisableFrameworkRetries(test)) {
        disableFrameworkRetries(test)
        return
      }

      if (!isTextTerminal) return

      const dynamicAtrRetryCount = dynamicAtrRetryCountByTest.get(getDynamicAtrTestKey(test))
      if (Number.isSafeInteger(dynamicAtrRetryCount)) {
        test._retries = dynamicAtrRetryCount
      } else if (isDynamicAtrEnabled) {
        // Cypress forbids calling retries(count) on the original runnable.
        // Ensure local retries: 0 overrides still reach the duration-based budget selection.
        test._retries = Math.max(1, test._retries)
      }
    }

    Cypress.on('test:before:run', (attributes, test) => {
      configureTestRetries(test)
    })

    Cypress.on('test:before:run:async', (attributes, test) => {
      configureTestRetries(test)
    })

    beforeEach(function () {
      const currentTest = Cypress.mocha.getRunner().suite.ctx.currentTest
      // The first test:before:run event can precede the suite configuration task.
      configureTestRetries(currentTest)
      const testName = currentTest.fullTitle()

      const retryMessage = retryReasonsByTestName.get(testName)
      if (retryMessage) {
        cy.task(
          'dd:log',
          `Retrying "${testName}" ${retryMessage}`
        )
        retryReasonsByTestName.delete(testName)
      }

      currentTestCommands = []
      commandStartTimes.clear()

      runBeforeEachTask({
        testId: currentTest.id,
        testName,
        annotations: getTestAnnotations(currentTest),
        testSuite: Cypress.mocha.getRootSuite().file,
        isEfdRetry: Cypress.mocha.getRunner().suite.ctx.currentTest._ddIsEfdRetry,
        efdRetryIndex: Cypress.mocha.getRunner().suite.ctx.currentTest._ddEfdRetryIndex,
      }).then(({ traceId, shouldSkip, shouldDiscard }) => {
        if (shouldDiscard || shouldSkip) {
          // No active span was opened. after:spec reports the skip without another browser round trip.
          this.currentTest._ddShouldDiscard = true
        }
        let rumCookiePromise
        if (traceId) {
          rumCookiePromise = setRumCorrelationCookie(traceId)
        }
        if (shouldSkip) {
          // Test Optimization requested this runtime skip through the Cypress support hook.
          currentTest._ddSkippedInBeforeEach = true
          this.skip()
        }
        if (rumCookiePromise) {
          return rumCookiePromise.then(restartRumSession)
        }
      }).then(() => {
        // Clear any commands accumulated during DD-owned setup (e.g. setCookie, RUM restart)
        // so they are not reported as user test steps.
        currentTestCommands = []
        commandStartTimes.clear()
      })
    })

    before(function () {
      cy.task('dd:testSuiteStart', {
        testAnnotations: getTestDeclarations(),
        testSuite: Cypress.mocha.getRootSuite().file,
        testSuiteAbsolutePath: Cypress.spec && Cypress.spec.absolute,
        isTextTerminal: Cypress.config('isTextTerminal'),
      }).then((suiteConfig) => {
        if (suiteConfig) {
          hasSuiteConfig = true
          frameworkRetries = suiteConfig.frameworkRetries
          originalRetries = suiteConfig.originalRetries
          configuredRetries = suiteConfig.configuredRetries
          const rawRetries = peekBrowserRetries()
          const metadata = rawRetries && typeof rawRetries === 'object' && browserRetryObjects.get(rawRetries)
          if (metadata) initializeBrowserRetryMetadata(metadata)
          if (!hasBrowserRetries &&
              !browserRetriesEqual(initialBrowserRetries, suiteConfig.configuredRetries)) {
            // Manual support can load after a browser configuration override already happened.
            browserRetries = overlayBrowserRetries(
              originalRetries, suiteConfig.configuredRetries, initialBrowserRetries
            )
            hasBrowserRetries = true
          }
          isEarlyFlakeDetectionEnabled = suiteConfig.isEarlyFlakeDetectionEnabled
          isKnownTestsEnabled = suiteConfig.isKnownTestsEnabled
          knownTestsForSuite = suiteConfig.knownTestsForSuite
          earlyFlakeDetectionSchedulingRetryCount = suiteConfig.earlyFlakeDetectionSchedulingRetryCount
          isTestManagementEnabled = suiteConfig.isTestManagementEnabled
          testManagementAttemptToFixRetries = suiteConfig.testManagementAttemptToFixRetries
          testManagementTests = suiteConfig.testManagementTests
          isImpactedTestsEnabled = suiteConfig.isImpactedTestsEnabled
          // Older Node plugins only report whether the spec changed.
          testImpactById = suiteConfig.testImpactById || (suiteConfig.isModifiedTest && {})
          isTestIsolationEnabled = suiteConfig.isTestIsolationEnabled
          isDynamicAtrEnabled = suiteConfig.isDynamicAtrEnabled
          shouldCollectCoverage = Boolean(suiteConfig.shouldCollectCoverage)
          useStatementCoverage = suiteConfig.coverageFormat === 'statements'
          isTextTerminal = suiteConfig.isTextTerminal
          if (isTextTerminal) {
            // The first test event can precede this task, and an earlier user hook can skip our beforeEach.
            Cypress.mocha.getRootSuite().eachTest(configureTestRetries)
          }
          rumTestExecutionIdCookieName = suiteConfig.rumTestExecutionIdCookieName
          if (Number.isFinite(suiteConfig.rumFlushWaitMillis)) {
            rumFlushWaitMillis = suiteConfig.rumFlushWaitMillis
          }
        }
      })
    })

    after(() => {
      // Root teardown still runs when a user root setup hook fails before Datadog setup.
      // Publish all declarations so Node-side recovery can annotate the skipped tests.
      if (!hasSuiteConfig) {
        cy.task('dd:testDeclarations', {
          testSuite: Cypress.mocha.getRootSuite().file,
          testAnnotations: getTestDeclarations(),
        })
      }
      dynamicAtrRetryCountByTest.clear()
      try {
        if (safeGetRum(originalWindow)) {
          originalWindow.dispatchEvent(new Event('beforeunload'))
        }
      } catch {
        // ignore error. It's usually a multi origin issue.
      }
    })

    afterEach(function () {
      const currentTest = Cypress.mocha.getRunner().suite.ctx.currentTest
      if (currentTest._ddShouldDiscard || currentTest._ddSkippedInBeforeEach) {
        return
      }
      const testName = currentTest.fullTitle()
      const attemptToFixState = currentTest._ddAttemptToFixState
      if (attemptToFixState && currentTest.state === 'failed') {
        attemptToFixState.hasFailed = true
        if (!attemptToFixState.failedError && currentTest.err) {
          attemptToFixState.failedError = currentTest.err
        }
      }

      // Check if this was a test management test that we suppressed the failure for.
      const suppressedTestFailure = suppressedTestFailures.get(testName)
      const suppressedError = suppressedTestFailure && suppressedTestFailure.error
      const isTestManagementTestThatFailed = !!suppressedError

      // For suppressed test management tests, convert Error to a serializable format for cy.task.
      const errorToReport = isTestManagementTestThatFailed
        ? { message: suppressedError.message, stack: suppressedError.stack }
        : currentTest.err

      const retries = peekBrowserRetries()
      const strategy = retries && typeof retries === 'object' && browserRetryDescriptor(retries, 'experimentalStrategy')
      const computed = nativeAccessorBudgets.get(currentTest)
      const hasNativeExperimentalRetries = strategy && !('value' in strategy)
        ? Boolean(computed && computed.experimental)
        : Boolean(strategy && strategy.value)
      const nativeRetryFloor = isDynamicAtrEnabled && hasNativeExperimentalRetries
        ? getNativeRetryBudget(currentTest)
        : 0
      const testInfo = {
        nativeRetryFloor,
        hasNativeExperimentalRetries,
        testId: currentTest.id,
        testName,
        testItTitle: currentTest.title,
        testSuite: Cypress.mocha.getRootSuite().file,
        testSuiteAbsolutePath: Cypress.spec && Cypress.spec.absolute,
        // Report the actual failed state to Datadog, not the pass state Cypress sees after suppression.
        state: isTestManagementTestThatFailed ? 'failed' : currentTest.state,
        // Include the actual error that was suppressed.
        error: errorToReport,
        isNew: currentTest._ddIsNew,
        isEfdRetry: currentTest._ddIsEfdRetry,
        isAttemptToFix: currentTest._ddIsAttemptToFix,
        annotations: getTestAnnotations(currentTest),
        isModified: currentTest._ddIsModified,
        hasNativeRetries: !!(currentTest._testConfig && currentTest._testConfig.unverifiedTestConfig &&
          currentTest._testConfig.unverifiedTestConfig.retries !== undefined),
        duration: currentTest.duration,
        // Mark suppressed tests so the plugin can tag them with the correct test management reason.
        isQuarantined: isTestManagementTestThatFailed && suppressedTestFailure.isQuarantined,
        isDisabled: isTestManagementTestThatFailed && suppressedTestFailure.isDisabled,
      }
      try {
        const invocationDetails = Cypress.mocha.getRunner().currentRunnable.invocationDetails
        testInfo.testSourceLine = invocationDetails.line
        testInfo.testSourceColumn = invocationDetails.column
        testInfo.testSourceStack = invocationDetails.stack
      } catch {}

      // Snapshot before any DD-owned Cypress commands so they are not reported as test steps.
      const commandsToReport = [...currentTestCommands]

      if (isTestManagementTestThatFailed) {
        suppressedTestFailures.delete(testName)
      }

      const rum = safeGetRum(originalWindow)
      if (rum) {
        testInfo.isRUMActive = true
        if (rum.stopSession) {
          rum.stopSession()
          // eslint-disable-next-line cypress/no-unnecessary-waiting
          cy.wait(rumFlushWaitMillis)
          // cy.wait only queues the delay. Freeze statement hits once the flush completes.
          if (shouldCollectCoverage) return cy.then(reportTest)
        }
      }
      return reportTest()

      function reportTest () {
        let coverage
        if (shouldCollectCoverage && originalWindow) {
          const previous = coverageSnapshot
          coverageSnapshot = undefined
          try {
            const data = originalWindow.__coverage__
            if (data && useStatementCoverage) {
              // The suite can override the global isolation setting. Only a shared page needs a baseline.
              const snapshot = Cypress.config('testIsolation') === true ? undefined : new Map()
              const baseline = previous && previous.source === data ? previous.files : undefined
              coverage = serializeCoverage(data, baseline, snapshot)
              if (snapshot) coverageSnapshot = { source: data, files: snapshot }
            } else {
              coverage = data
            }
          } catch {
            // The app can be cross-origin or expose invalid coverage. Still finish the test.
          }
        }

        return cy.task('dd:afterEach', { test: testInfo, coverage, commands: commandsToReport }).then((taskResult) => {
          // Preserve the first-attempt result until Cypress starts the retry runnable.
          // Changing the completed test here is too late for Cypress's retry lifecycle.
          if (taskResult && Number.isSafeInteger(taskResult.dynamicAtrRetryCount)) {
            dynamicAtrRetryCountByTest.set(getDynamicAtrTestKey(currentTest), taskResult.dynamicAtrRetryCount)
          }
          // Attempt-to-fix clones share the original runnable ID, so a later passing execution would
          // overwrite Cypress's failed state and exit 0. Restore the prior failure after Datadog has
          // recorded this execution's actual status so Cypress keeps the test failed.
          if (attemptToFixState && attemptToFixState.hasFailed && currentTest.state !== 'failed') {
            currentTest.state = 'failed'
            if (currentTest._cypressTestStatusInfo && currentTest._cypressTestStatusInfo.outerStatus) {
              currentTest._cypressTestStatusInfo.outerStatus = 'failed'
            }
            if (attemptToFixState.failedError) {
              currentTest.err = attemptToFixState.failedError
            }
          }
        })
      }
    })

    const rootSuite = Cypress.mocha.getRootSuite()
    // Cypress 6 uses a browser without Array.prototype.at.
    const ddAfterEachHook = Array.isArray(rootSuite._afterEach)
      // eslint-disable-next-line unicorn/prefer-at
      ? rootSuite._afterEach[rootSuite._afterEach.length - 1]
      : undefined
    const runner = Cypress.mocha.getRunner()
    const oldHook = runner && runner.hook
    if (typeof oldHook === 'function') {
      // Mocha still runs all root afterEach hooks when a root beforeEach calls this.skip().
      // Skipping Datadog's afterEach and any later root afterEach hooks avoids tearing down
      // state whose paired beforeEach never ran (which can hang Cypress if an afterEach throws).
      runner.hook = function (name, fn) {
        const suite = this.suite
        const test = this.test
        if (
          name === 'afterEach' &&
          suite === Cypress.mocha.getRootSuite() &&
          test &&
          test._ddSkippedInBeforeEach &&
          Array.isArray(suite._afterEach)
        ) {
          delete test._ddSkippedInBeforeEach
          const ddAfterEachIndex = ddAfterEachHook ? suite._afterEach.indexOf(ddAfterEachHook) : -1
          if (ddAfterEachIndex >= 0) {
            const originalAfterEach = suite._afterEach
            let restored = false
            const restoreAfterEach = () => {
              if (!restored) {
                restored = true
                suite._afterEach = originalAfterEach
              }
            }
            suite._afterEach = originalAfterEach.slice(0, ddAfterEachIndex)
            try {
              return oldHook.call(this, name, function () {
                restoreAfterEach()
                return fn.apply(this, arguments)
              })
            } catch (err) {
              restoreAfterEach()
              throw err
            }
          }
        }
        return oldHook.apply(this, arguments)
      }
    }
  }

  const supportRoot = Cypress.mocha.getRootSuite()
  supportRoot[Symbol.for('dd-trace.cypress.install-lifecycle')] = installLifecycleHooks
  if (!supportRoot[Symbol.for('dd-trace.cypress.defer-lifecycle')]) installLifecycleHooks()
}

/**
 * @typedef {{
 *   counters: Record<string, number>, indices: Record<string, number>, locations: number[], hits: number[]
 * }} FileSnapshot
 */

/**
 * Statement IDs can be sparse or reassigned when the app is rebuilt.
 * @param {FileSnapshot} previous
 * @param {string} id
 * @param {import('istanbul-lib-coverage').Range} location
 */
function previousHits (previous, id, { start, end }) {
  const index = previous.indices[id]
  if (index === undefined) return 0
  const offset = index * 4
  const { locations } = previous
  if (locations[offset] !== start.line || locations[offset + 1] !== start.column ||
      locations[offset + 2] !== end.line || locations[offset + 3] !== end.column) return 0
  return previous.hits[index]
}

/**
 * Keep the Istanbul object graph out of cy.task: Cypress scans nested objects for binary data
 * with a linear search through all previously visited objects. Only statements feed line coverage.
 * @param {Record<string, import('istanbul-lib-coverage').FileCoverageData & { all?: boolean }>} coverage
 * @param {Map<string, FileSnapshot> | undefined} previous
 * @param {Map<string, FileSnapshot> | undefined} snapshot
 */
function serializeCoverage (coverage, previous, snapshot) {
  const files = []
  for (const filename of Object.keys(coverage)) {
    const file = coverage[filename]
    const prior = previous && previous.get(filename)
    const sameCounters = prior && prior.counters === file.s
    const indices = snapshot && Object.create(null)
    const locations = []
    const hits = []
    const totals = sameCounters ? [] : hits
    let reset = false
    for (const id of Object.keys(file.s)) {
      const location = file.statementMap[id]
      const { start, end } = location
      locations.push(start.line, start.column, end.line, end.column)
      if (indices) indices[id] = hits.length
      const count = file.s[id]
      if (sameCounters) {
        totals.push(count)
        const before = previousHits(prior, id, location)
        // A decrease reveals a file reset even if other statements already reached their previous counts.
        if (count < before) reset = true
        hits.push(count - before)
      } else {
        hits.push(count)
      }
    }
    if (snapshot) snapshot.set(filename, { counters: file.s, indices, locations, hits: totals })
    files.push([filename, locations, reset ? totals : hits, file.all === true])
  }
  return JSON.stringify(files)
}

// If the test is using multi domain with cy.origin, trying to access
// window properties will result in a cross origin error.
function safeGetRum (window) {
  try {
    return window.DD_RUM
  } catch {
    return null
  }
}

/** @param {string} message */
function warnMissingBeforeEachTaskResult (message) {
  // eslint-disable-next-line no-console
  console.warn(message)
}

function disableFrameworkRetries (test) {
  test._retries = 0
}

/** @param {object} test */
function getNativeRetryOverrides (test) {
  for (let current = test; current; current = current.parent) {
    const config = current._testConfig
    const overrides = config && (config.unverifiedTestConfig || config)
    if (overrides && overrides.retries !== undefined) return overrides
  }
}

function getRetriedTests (test, numRetries, tags) {
  const retriedTests = []
  for (let retryIndex = 0; retryIndex < numRetries; retryIndex++) {
    // TODO: signal in framework logs that this is a retry.
    // TODO: Change it so these tests are allowed to fail.
    const clonedTest = test.clone()
    disableFrameworkRetries(clonedTest)
    if (tags.includes('_ddIsEfdRetry')) {
      clonedTest._ddEfdRetryIndex = retryIndex + 1
    }
    for (const tag of tags) {
      if (tag) {
        clonedTest[tag] = true
      }
    }
    retriedTests.push(clonedTest)
  }
  return retriedTests
}
