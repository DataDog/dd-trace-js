'use strict'

const http = require('http')
const zlib = require('zlib')
const express = require('express')
const bodyParser = require('body-parser')
const msgpack = require('@msgpack/msgpack')
const multer = require('multer')
const upload = multer()

const FakeAgent = require('./helpers/fake-agent')

const DEFAULT_SETTINGS = {
  code_coverage: true,
  tests_skipping: true,
  itr_enabled: true,
  require_git: false,
  early_flake_detection: {
    enabled: false,
    slow_test_retries: {
      '5s': 3,
    },
  },
  flaky_test_retries_enabled: false,
  di_enabled: false,
  known_tests_enabled: false,
  test_management: {
    enabled: false,
  },
  impacted_tests_enabled: false,
  coverage_report_upload_enabled: false,
}

const DEFAULT_SUITES_TO_SKIP = []
const DEFAULT_SKIPPABLE_COVERAGE = {}
const DEFAULT_GIT_UPLOAD_STATUS = 200
const DEFAULT_KNOWN_TESTS_RESPONSE_STATUS = 200
const DEFAULT_INFO_RESPONSE = {
  endpoints: ['/evp_proxy/v2', '/debugger/v1/input'],
}
const DEFAULT_CORRELATION_ID = '1234'
const DEFAULT_KNOWN_TESTS = ['test-suite1.js.test-name1', 'test-suite2.js.test-name2']

const DEFAULT_TEST_MANAGEMENT_TESTS = {}
const DEFAULT_TEST_MANAGEMENT_TESTS_RESPONSE_STATUS = 200

class FakeCiVisIntake extends FakeAgent {
  #settings = DEFAULT_SETTINGS
  #settingsResponses = []
  #settingsResponseDelayMs = 0
  #settingsResponseStatusCode = 200
  #settingsResponseStatusCodes = []
  #mediaResponseDelayMs = 0
  #mediaResponsesPending = false
  #mediaResponseStatusCode = 201
  #suitesToSkip = DEFAULT_SUITES_TO_SKIP
  #skippableCoverage = DEFAULT_SKIPPABLE_COVERAGE
  #gitUploadStatus = DEFAULT_GIT_UPLOAD_STATUS
  #infoResponse = DEFAULT_INFO_RESPONSE
  #correlationId = DEFAULT_CORRELATION_ID
  #knownTests = DEFAULT_KNOWN_TESTS
  #knownTestsStatusCode = DEFAULT_KNOWN_TESTS_RESPONSE_STATUS
  #waitingTime = 0
  #knownTestsPageIndex = 0
  #testManagementResponse = DEFAULT_TEST_MANAGEMENT_TESTS
  #testManagementResponses = []
  #testManagementRequestModules = []
  #testManagementResponseStatusCode = DEFAULT_TEST_MANAGEMENT_TESTS_RESPONSE_STATUS
  #skippableSuitesResponseStatusCode = 200
  #stopped = false
  #pendingWaits = new Set()
  #responseTimers = new Set()
  /** @type {Set<import('net').Socket>} */
  #sockets = new Set()
  #pendingRequests = 0
  /** @type {Set<() => void>} */
  #drainListeners = new Set()

  /**
   * @param {number} delayMs
   * @param {() => void} fn
   */
  #scheduleResponse (delayMs, fn) {
    // A delayed response is still emitted after the client disconnects,
    // so it stays pending until then.
    this.#pendingRequests++
    const timerId = setTimeout(() => {
      this.#responseTimers.delete(timerId)
      if (!this.#stopped) fn()
      this.#settleRequest()
    }, delayMs)
    this.#responseTimers.add(timerId)
  }

  #settleRequest () {
    this.#pendingRequests--
    this.#notifyDrain()
  }

  #notifyDrain () {
    for (const listener of this.#drainListeners) listener()
  }

  /**
   * Waits until every connection is closed and every request has been answered or aborted.
   *
   * @param {number} timeoutMs - Upper bound for connections that outlive the exited child.
   * @returns {Promise<void>}
   */
  #waitForDrain (timeoutMs) {
    return this.#createCancellableWait(({ resolve, onCleanup, setTimer }) => {
      let immediate
      const check = () => {
        if (this.#sockets.size === 0 && this.#pendingRequests <= 0) resolve()
      }
      onCleanup(() => {
        clearImmediate(immediate)
        this.#drainListeners.delete(check)
      })
      setTimer(resolve, timeoutMs)
      // An exited child's loopback connections are already queued, so let
      // one poll phase accept them before checking.
      setTimer(() => {
        immediate = setImmediate(() => {
          this.#drainListeners.add(check)
          check()
        })
      }, 0)
    })
  }

  /**
   * Creates a promise whose timers and listeners are cleaned up automatically on
   * settlement or when `stop()` / `cancelPendingWaits()` cancels pending waits.
   *
   * @template T
   * @param {(helpers: {
   *   resolve: (value?: T) => void,
   *   reject: (error: unknown) => void,
   *   onCleanup: (fn: () => void) => void,
   *   listenMessages: (handler: (message: object) => void) => () => void,
   *   setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>,
   *   isSettled: () => boolean,
   * }) => void} setup
   * @returns {Promise<T>}
   */
  #createCancellableWait (setup) {
    if (this.#stopped) {
      const promise = Promise.reject(new Error('FakeCiVisIntake stopped'))
      promise.catch(() => {})
      return promise
    }
    let cancelWait
    const promise = new Promise((resolve, reject) => {
      let settled = false
      const cleanups = []
      const runCleanups = () => {
        if (settled) return false
        settled = true
        this.#pendingWaits.delete(cancelWait)
        for (const fn of cleanups) {
          fn()
        }
        return true
      }
      cancelWait = (reason) => {
        if (!runCleanups()) return
        promise.catch(() => {})
        reject(reason)
      }
      this.#pendingWaits.add(cancelWait)
      try {
        setup({
          resolve: (value) => {
            if (runCleanups()) resolve(value)
          },
          reject: (error) => {
            if (runCleanups()) reject(error)
          },
          onCleanup: (fn) => {
            cleanups.push(fn)
          },
          listenMessages: (handler) => {
            this.on('message', handler)
            const stopListening = () => this.off('message', handler)
            cleanups.push(stopListening)
            return stopListening
          },
          setTimer: (fn, ms) => {
            const timerId = setTimeout(fn, ms)
            cleanups.push(() => clearTimeout(timerId))
            return timerId
          },
          isSettled: () => settled,
        })
      } catch (error) {
        if (runCleanups()) reject(error)
      }
    })
    return promise
  }

  /**
   * Cancels all in-flight intake wait promises without invoking their assertion callbacks.
   *
   * @param {Error} [reason]
   */
  cancelPendingWaits (reason = new Error('FakeCiVisIntake stopped')) {
    const waits = Array.from(this.#pendingWaits)
    this.#pendingWaits.clear()
    for (const cancel of waits) {
      cancel(reason)
    }
  }

  #getSkippableResponse () {
    const meta = { correlation_id: this.#correlationId }
    if (Object.keys(this.#skippableCoverage).length) {
      meta.coverage = this.#skippableCoverage
    }
    return { data: this.#suitesToSkip, meta }
  }

  setKnownTestsResponseCode (statusCode) {
    this.#knownTestsStatusCode = statusCode
  }

  setKnownTests (newKnownTestsResponse) {
    this.#knownTests = newKnownTestsResponse
  }

  setInfoResponse (newInfoResponse) {
    this.#infoResponse = newInfoResponse
  }

  setGitUploadStatus (newStatus) {
    this.#gitUploadStatus = newStatus
  }

  setSuitesToSkip (newSuitesToSkip) {
    this.#suitesToSkip = newSuitesToSkip
  }

  setSkippableCoverage (newSkippableCoverage) {
    this.#skippableCoverage = newSkippableCoverage
  }

  setItrCorrelationId (newCorrelationId) {
    this.#correlationId = newCorrelationId
  }

  setSettings (newSettings) {
    this.#settings = newSettings
  }

  /**
   * Sets library configuration responses to return in order.
   *
   * @param {object[]} responses
   */
  setSettingsResponses (responses) {
    this.#settingsResponses = responses.slice()
  }

  /**
   * Delays settings responses to exercise initialization ordering.
   *
   * @param {number} delayMs
   */
  setSettingsResponseDelay (delayMs) {
    this.#settingsResponseDelayMs = delayMs
  }

  setSettingsResponseCode (statusCode) {
    this.#settingsResponseStatusCode = statusCode
  }

  /**
   * @param {number[]} statusCodes
   */
  setSettingsResponseStatusCodes (statusCodes) {
    this.#settingsResponseStatusCodes = statusCodes.slice()
  }

  // Lets a test simulate the media endpoint failing (e.g. 500) to verify the
  // cypress run still completes and reports normally when an upload fails.
  setMediaResponseStatusCode (statusCode) {
    this.#mediaResponseStatusCode = statusCode
  }

  /**
   * @param {number} delayMs - Delay before responding to screenshot uploads
   */
  setMediaResponseDelay (delayMs) {
    this.#mediaResponseDelayMs = delayMs
  }

  /**
   * Leaves media requests open until the client cancels them.
   *
   */
  setMediaResponsesPending () {
    this.#mediaResponsesPending = true
  }

  setWaitingTime (newWaitingTime) {
    this.#waitingTime = newWaitingTime
  }

  getTestManagementRequestModules () {
    return this.#testManagementRequestModules.slice()
  }

  setTestManagementTests (newTestManagementTests) {
    this.#testManagementResponse = newTestManagementTests
  }

  /**
   * Sets Test Management responses to return in order.
   *
   * @param {object[]} responses
   */
  setTestManagementTestResponses (responses) {
    this.#testManagementResponses = responses.slice()
  }

  setTestManagementTestsResponseCode (newStatusCode) {
    this.#testManagementResponseStatusCode = newStatusCode
  }

  setSkippableSuitesResponseCode (statusCode) {
    this.#skippableSuitesResponseStatusCode = statusCode
  }

  async start () {
    this.#stopped = false
    // A previous run's delayed responses may have been cleared by stop().
    this.#pendingRequests = 0
    const app = express()
    app.use((req, res, next) => {
      this.#pendingRequests++
      res.once('close', () => this.#settleRequest())
      next()
    })
    app.use(bodyParser.raw({ limit: Infinity, type: 'application/msgpack' }))

    const handleV04Traces = (req, res) => {
      if (req.body.length === 0) return res.status(200).send()
      res.status(200).send({ rate_by_service: { 'service:,env:': 1 } })
      this.emit('message', {
        headers: req.headers,
        payload: msgpack.decode(req.body, { useBigInt64: true }),
        url: req.url,
      })
    }

    // Both methods the Agent accepts for trace intake: the legacy writer sends
    // PUT, and a writer built on libdatadog sends POST.
    app.put('/v0.4/traces', handleV04Traces)
    app.post('/v0.4/traces', handleV04Traces)

    app.get('/info', (req, res) => {
      res.status(200).send(JSON.stringify(this.#infoResponse))
      this.emit('message', {
        headers: req.headers,
        url: req.url,
      })
    })

    app.post('/dogstatsd/v2/proxy', express.text({ type: () => true }), (req, res) => {
      res.status(200).send('OK')
      this.emit('message', { headers: req.headers, payload: req.body, url: req.url })
    })

    // It can be slowed down with setWaitingTime
    app.post(['/api/v2/citestcycle', '/evp_proxy/:version/api/v2/citestcycle'], (req, res) => {
      this.#scheduleResponse(this.#waitingTime || 0, () => {
        res.status(200).send('OK')
        this.emit('message', {
          headers: req.headers,
          payload: msgpack.decode(req.body, { useBigInt64: true }),
          url: req.url,
        })
      })
    })

    app.post([
      '/api/v2/git/repository/search_commits',
      '/evp_proxy/:version/api/v2/git/repository/search_commits',
    ], (req, res) => {
      res.status(this.#gitUploadStatus).send(JSON.stringify({ data: [] }))
      this.emit('message', {
        headers: req.headers,
        payload: req.body,
        url: req.url,
      })
    })

    app.post([
      '/api/v2/git/repository/packfile',
      '/evp_proxy/:version/api/v2/git/repository/packfile',
    ], (req, res) => {
      res.status(202).send('')
      this.emit('message', {
        headers: req.headers,
        url: req.url,
      })
    })

    app.post([
      '/api/v2/citestcov',
      '/evp_proxy/:version/api/v2/citestcov',
    ], upload.any(), (req, res) => {
      res.status(200).send('OK')

      const coveragePayloads = req.files
        .filter((file) => file.fieldname !== 'event')
        .map((file) => {
          return {
            name: file.fieldname,
            type: file.mimetype,
            filename: file.originalname,
            content: msgpack.decode(file.buffer),
          }
        })

      this.emit('message', {
        headers: req.headers,
        payload: coveragePayloads,
        url: req.url,
      })
    })

    // Coverage report upload endpoint - one file per request
    app.post([
      '/api/v2/cicovreprt',
      '/evp_proxy/:version/api/v2/cicovreprt',
    ], upload.any(), (req, res) => {
      res.status(200).send('OK')

      const coverageFile = req.files.find(f => f.fieldname === 'coverage')
      const eventFile = req.files.find(f => f.fieldname === 'event')

      this.emit('message', {
        headers: req.headers,
        coverageFile: coverageFile && {
          name: coverageFile.fieldname,
          content: zlib.gunzipSync(coverageFile.buffer).toString('utf8'),
        },
        eventFile: eventFile && {
          name: eventFile.fieldname,
          content: JSON.parse(eventFile.buffer.toString('utf8')),
        },
        url: req.url,
      })
    })

    app.post([
      '/api/v2/ci/test-runs/:traceId/media',
      '/evp_proxy/:version/api/v2/ci/test-runs/:traceId/media',
      '/api/v2/ci/test-suites/:testSessionId/:testSuiteId/media',
    ], express.raw({ limit: Infinity, type: '*/*' }), (req, res) => {
      const receivedAtMs = Date.now()
      const respond = () => {
        res.status(this.#mediaResponseStatusCode).send()
        this.emit('message', {
          headers: req.headers,
          media: {
            traceId: req.params.traceId,
            testSessionId: req.params.testSessionId,
            testSuiteId: req.params.testSuiteId,
            contentType: req.headers['content-type'],
            // Metadata is carried as query params (not X-Dd-* headers) so it survives the Agent's
            // evp_proxy, which forwards only an allow-listed header set.
            idempotencyKey: req.query.idempotency_key,
            capturedAt: req.query.captured_at_ms,
            content: req.body,
            receivedAtMs,
          },
          url: req.url,
        })
      }

      if (this.#mediaResponsesPending) {
        return
      }
      if (this.#mediaResponseDelayMs > 0) {
        this.#scheduleResponse(this.#mediaResponseDelayMs, respond)
      } else {
        respond()
      }
    })

    app.post([
      '/api/v2/libraries/tests/services/setting',
      '/evp_proxy/:version/api/v2/libraries/tests/services/setting',
    ], (req, res) => {
      const respond = () => {
        const settingsResponseStatusCode = this.#settingsResponseStatusCodes.shift() ??
          this.#settingsResponseStatusCode
        const settings = this.#settingsResponses.length
          ? this.#settingsResponses.shift()
          : this.#settings
        res.status(settingsResponseStatusCode)
        if (settingsResponseStatusCode >= 200 && settingsResponseStatusCode < 300) {
          res.send(JSON.stringify({
            data: {
              attributes: settings,
            },
          }))
        } else {
          res.send(JSON.stringify({ errors: ['error'] }))
        }
        this.emit('message', {
          headers: req.headers,
          url: req.url,
        })
      }

      if (this.#settingsResponseDelayMs > 0) {
        this.#scheduleResponse(this.#settingsResponseDelayMs, respond)
      } else {
        respond()
      }
    })

    app.post([
      '/api/v2/ci/tests/skippable',
      '/evp_proxy/:version/api/v2/ci/tests/skippable',
    ], express.json(), (req, res) => {
      if (this.#skippableSuitesResponseStatusCode < 200 || this.#skippableSuitesResponseStatusCode >= 300) {
        res.status(this.#skippableSuitesResponseStatusCode).send(JSON.stringify({ errors: ['error'] }))
        return
      }
      res.status(this.#skippableSuitesResponseStatusCode).send(JSON.stringify(this.#getSkippableResponse()))
      this.emit('message', {
        headers: req.headers,
        payload: req.body,
        url: req.url,
      })
    })

    app.post([
      '/api/v2/ci/libraries/tests',
      '/evp_proxy/:version/api/v2/ci/libraries/tests',
    ], (req, res) => {
      // The endpoint returns compressed data if 'accept-encoding' is set to 'gzip'
      const isGzip = req.headers['accept-encoding'] === 'gzip'

      let responseData
      if (Array.isArray(this.#knownTests)) {
        // Paginated mode: knownTests is an array of page responses
        const page = this.#knownTestsPageIndex < this.#knownTests.length
          ? this.#knownTests[this.#knownTestsPageIndex]
          : null
        this.#knownTestsPageIndex++
        if (page) {
          responseData = JSON.stringify(page)
        } else {
          res.status(404).send('')
          return
        }
      } else {
        // Legacy single-response mode
        responseData = JSON.stringify({
          data: {
            attributes: {
              tests: this.#knownTests,
            },
          },
        })
      }

      res.setHeader('content-type', 'application/json')
      if (isGzip) {
        res.setHeader('content-encoding', 'gzip')
      }
      res.status(this.#knownTestsStatusCode).send(isGzip ? zlib.gzipSync(responseData) : responseData)
      this.emit('message', {
        headers: req.headers,
        url: req.url,
      })
    })

    app.post([
      '/api/v2/logs',
      '/debugger/v1/input',
    ], express.json(), (req, res) => {
      res.status(200).send('OK')
      this.emit('message', {
        headers: req.headers,
        url: req.url,
        logMessage: req.body,
      })
    })

    app.post([
      '/api/v2/test/libraries/test-management/tests',
      '/evp_proxy/:version/api/v2/test/libraries/test-management/tests',
    ], express.json(), (req, res) => {
      res.setHeader('content-type', 'application/json')
      const testManagementResponse = this.#testManagementResponses.length
        ? this.#testManagementResponses.shift()
        : this.#testManagementResponse
      const data = JSON.stringify({
        data: {
          attributes: {
            modules: testManagementResponse,
          },
        },
      })
      this.#testManagementRequestModules.push(req.body?.data?.attributes?.module)
      res.status(this.#testManagementResponseStatusCode).send(data)
      this.emit('message', {
        headers: req.headers,
        payload: req.body,
        url: req.url,
      })
    })

    app.post(['/api/v2/apmtelemetry', '/telemetry/proxy/api/v2/apmtelemetry'], express.json(), (req, res) => {
      res.status(200).send()
      if (req.body?.payload?.namespace !== 'civisibility') return
      this.emit('message', {
        headers: req.headers,
        payload: req.body,
        url: req.url,
      })
    })

    return new Promise((resolve, reject) => {
      const timeoutObj = setTimeout(() => {
        reject(new Error('Intake timed out starting up'))
      }, 10000)
      this.server = http.createServer(app)
      this.server.on('error', reject)
      this.server.on('connection', (socket) => {
        this.#sockets.add(socket)
        socket.once('close', () => {
          this.#sockets.delete(socket)
          this.#notifyDrain()
        })
      })
      this.server.listen(this.port, () => {
        this.port = (/** @type {import('net').AddressInfo} */ (this.server.address())).port
        clearTimeout(timeoutObj)
        resolve(this)
      })
    })
  }

  resetKnownTestsPageIndex () {
    this.#knownTestsPageIndex = 0
  }

  stop () {
    this.#stopped = true
    this.#settings = DEFAULT_SETTINGS
    this.#settingsResponses = []
    this.#settingsResponseDelayMs = 0
    this.#settingsResponseStatusCode = 200
    this.#settingsResponseStatusCodes = []
    this.#suitesToSkip = DEFAULT_SUITES_TO_SKIP
    this.#skippableCoverage = DEFAULT_SKIPPABLE_COVERAGE
    this.#gitUploadStatus = DEFAULT_GIT_UPLOAD_STATUS
    this.#knownTestsStatusCode = DEFAULT_KNOWN_TESTS_RESPONSE_STATUS
    this.#knownTestsPageIndex = 0
    this.#infoResponse = DEFAULT_INFO_RESPONSE
    this.#mediaResponseDelayMs = 0
    this.#mediaResponsesPending = false
    this.#testManagementResponseStatusCode = DEFAULT_TEST_MANAGEMENT_TESTS_RESPONSE_STATUS
    this.#testManagementResponse = DEFAULT_TEST_MANAGEMENT_TESTS
    this.#testManagementResponses = []
    this.#skippableSuitesResponseStatusCode = 200
    this.cancelPendingWaits()
    for (const timerId of this.#responseTimers) {
      clearTimeout(timerId)
    }
    this.#responseTimers.clear()
    this.removeAllListeners()
    this.#waitingTime = 0
    return super.stop()
  }

  // Gather payloads while childProcess runs, then run onPayload once on the
  // accumulated buffer after the child emits `'exit'` and the intake has drained its
  // connections, waiting at most `gracePeriod` ms for that drain. `hardTimeout`
  // is a backstop for a genuinely hung child — bump it per-call only when a
  // workload's child runtime is provably above the default.
  /**
   * @param {import('child_process').ChildProcess | import('node:events').EventEmitter} childProcess
   *   Source of the `'exit'` event. `exitCode` / `signalCode` are read synchronously
   *   so a child that has already exited is handled correctly.
   * @param {(message: object) => boolean} [payloadMatch] Per-message filter; falsy
   *   accepts everything.
   * @param {(payloads: object[]) => void} onPayload Assertion callback, invoked once
   *   on the post-exit buffer. Callers can read `childProcess.exitCode` immediately
   *   after the returned promise resolves.
   * @param {{ gracePeriod?: number, hardTimeout?: number, captureOutput?: boolean }} [options]
   */
  gatherPayloadsUntilChildExit (childProcess, payloadMatch, onPayload, options = {}) {
    const { gracePeriod = 1000, hardTimeout = 30_000, captureOutput = false } = options
    const payloads = []
    let stdout = ''
    let stderr = ''

    return this.#createCancellableWait(({ resolve, reject, onCleanup, listenMessages, setTimer, isSettled }) => {
      const stdoutHandler = chunk => { stdout = (stdout + chunk.toString()).slice(-64 * 1024) }
      const stderrHandler = chunk => { stderr = (stderr + chunk.toString()).slice(-64 * 1024) }

      const exitHandler = () => {
        if (isSettled()) return
        // Hung-child backstop is moot once the child has exited; only the
        // grace period applies from here. Without this, a child exiting
        // close to `hardTimeout` races the grace timer and rejects with a
        // wrong "child still running" message instead of running the
        // assertion.
        clearTimeout(hardTimer)
        this.#waitForDrain(gracePeriod).then(() => {
          if (isSettled()) return
          if (payloads.length === 0) {
            reject(new Error(
              'gatherPayloadsUntilChildExit: child exited with no matching payloads ' +
              `(after draining the intake for at most ${gracePeriod}ms)`
            ))
            return
          }
          try {
            onPayload(payloads)
            resolve()
          } catch (error) {
            reject(error)
          }
        }, reject)
      }

      const hardTimer = setTimer(() => {
        reject(new Error(
          `gatherPayloadsUntilChildExit: hard timeout of ${hardTimeout}ms expired (child still running)` +
          (captureOutput ? `\nChild stdout:\n${stdout}\nChild stderr:\n${stderr}` : '')
        ))
      }, hardTimeout)

      listenMessages((message) => {
        if (!isSettled() && (!payloadMatch || payloadMatch(message))) {
          payloads.push(message)
        }
      })

      onCleanup(() => {
        childProcess.off('exit', exitHandler)
        if (captureOutput) {
          childProcess.stdout?.off('data', stdoutHandler)
          childProcess.stderr?.off('data', stderrHandler)
        }
      })
      if (captureOutput) {
        childProcess.stdout?.on('data', stdoutHandler)
        childProcess.stderr?.on('data', stderrHandler)
      }

      // Child may already have exited (very fast spawn-and-die).
      if (childProcess.exitCode !== null || childProcess.signalCode != null) {
        queueMicrotask(exitHandler)
      } else {
        childProcess.once('exit', exitHandler)
      }
    })
  }

  // Similar to gatherPayloads but resolves if enough payloads have been gathered
  // to make the assertions pass. It times out after maxGatheringTime so it should
  // always be faster or as fast as gatherPayloads
  gatherPayloadsMaxTimeout (payloadMatch, onPayload, maxGatheringTime = 15000) {
    const payloads = []
    return /** @type {Promise<void>} */ (this.#createCancellableWait(
      ({ resolve, reject, listenMessages, setTimer, isSettled }) => {
        setTimer(() => {
          if (isSettled()) return
          try {
            onPayload(payloads)
            resolve()
          } catch (e) {
            reject(e)
          }
        }, maxGatheringTime)
        listenMessages((message) => {
          if (isSettled()) return
          if (!payloadMatch || payloadMatch(message)) {
            payloads.push(message)
            try {
              onPayload(payloads)
              resolve()
            } catch {
              // Assertion not yet satisfied — we'll try again when a new payload arrives.
              // The timeout handler will re-run onPayload and reject with the actual error.
            }
          }
        })
      }
    ))
  }

  gatherPayloads (payloadMatch, gatheringTime = 15000) {
    const payloads = []
    return this.#createCancellableWait(({ resolve, reject, listenMessages, setTimer, isSettled }) => {
      setTimer(() => {
        if (payloads.length === 0) {
          reject(new Error('No payloads were received'))
        } else {
          resolve(payloads)
        }
      }, gatheringTime)
      listenMessages((message) => {
        if (isSettled()) return
        if (!payloadMatch || payloadMatch(message)) {
          payloads.push(message)
        }
      })
    })
  }

  /**
   * @template T
   * @param {((message: object) => boolean) | undefined} payloadMatch
   * @param {number | undefined} timeout
   * @param {(message: object) => T | Promise<T>} [onMatch]
   * @returns {Promise<T>}
   */
  #waitForPayload (payloadMatch, timeout, onMatch) {
    return this.#createCancellableWait(({ resolve, reject, listenMessages, setTimer, isSettled }) => {
      let matched = false
      const timeoutId = setTimer(() => {
        if (!matched) {
          reject(new Error('Timeout'))
        }
      }, timeout || 15000)
      const stopListening = listenMessages((message) => {
        if (matched || isSettled()) return
        if (!payloadMatch || payloadMatch(message)) {
          matched = true
          clearTimeout(timeoutId)
          stopListening()
          if (typeof onMatch !== 'function') {
            resolve(/** @type {T} */ (message))
            return
          }
          Promise.resolve()
            .then(() => isSettled() ? undefined : onMatch(message))
            .then(resolve, reject)
        }
      })
    })
  }

  payloadReceived (payloadMatch, timeout) {
    return this.#waitForPayload(payloadMatch, timeout)
  }

  assertPayloadReceived (fn, messageMatch, timeout) {
    return this.#waitForPayload(messageMatch, timeout, fn)
  }
}

module.exports = { FakeCiVisIntake }
