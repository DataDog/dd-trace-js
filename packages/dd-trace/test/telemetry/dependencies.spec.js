'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

const { describe, it, beforeEach, afterEach } = require('mocha')
const sinon = require('sinon')
const proxyquire = require('proxyquire')
const dc = require('dc-polyfill')

require('../setup/core')

const moduleLoadStartChannel = dc.channel('dd-trace:moduleLoadStart')
const originalSetImmediate = global.setImmediate

describe('dependencies', () => {
  function setImmediate2 (callback, ...args) {
    callback(...args)
    return { unref () {} }
  }

  setImmediate2.__promisify__ = function (...args) {
    setImmediate2(() => undefined, ...args)
    return Promise.resolve()
  }

  describe('start', () => {
    it('should subscribe', () => {
      const subscribe = sinon.stub()
      const dc = { channel () { return { subscribe } } }
      const dependencies = proxyquire('../../src/telemetry/dependencies', {
        'dc-polyfill': dc,
      })

      dependencies.start()
      sinon.assert.calledOnce(subscribe)
    })
  })

  describe('with ESM module loads published before start', () => {
    const filename = 'file://c/Users/user/project/node_modules/esm-only/index.js'
    let dependencies
    let sendData

    beforeEach(() => {
      sendData = sinon.stub()
      dependencies = proxyquire('../../src/telemetry/dependencies', {
        './send-data': { sendData },
        '../require-package-json': sinon.stub().returns({ version: '1.0.0' }),
        '../esm-module-load': { getPublishedModuleLoads: () => [filename] },
      })
      global.setImmediate = setImmediate2
    })

    afterEach(() => {
      dependencies.stop()
      global.setImmediate = originalSetImmediate
    })

    it('should send them along with the cached requires', () => {
      dependencies.start({}, 'test', 'host', sinon.stub(), sinon.stub())
      moduleLoadStartChannel.publish({})

      sinon.assert.calledWithMatch(sendData, {}, 'test', 'host', 'app-dependencies-loaded', {
        dependencies: [{ name: 'esm-only', version: '1.0.0' }],
      })
    })
  })

  describe('on event', () => {
    const config = {}
    const application = 'test'
    const host = 'host'
    const basepathWithoutNodeModules = process.cwd().replace(/node_modules/g, 'nop')
    const fileURIWithoutNodeModules = 'file://c/Users/user/project'
    let dependencies
    let sendData
    let requirePackageJson
    let getRetryData
    let updateRetryData

    beforeEach(() => {
      requirePackageJson = sinon.stub()
      sendData = sinon.stub()
      getRetryData = sinon.stub()
      updateRetryData = sinon.stub()
      dependencies = proxyquire('../../src/telemetry/dependencies', {
        './index': { getRetryData, updateRetryData },
        './send-data': { sendData },
        '../require-package-json': requirePackageJson,
      })

      global.setImmediate = setImmediate2

      dependencies.start(config, application, host, getRetryData, updateRetryData)

      // force first publish to load cached requires
      moduleLoadStartChannel.publish({})
    })

    afterEach(() => {
      dependencies.stop()
      sendData.reset()
      getRetryData.reset()
      updateRetryData.reset()
      global.setImmediate = originalSetImmediate
    })

    it('should not fail with invalid data', () => {
      moduleLoadStartChannel.publish(null)
      moduleLoadStartChannel.publish({})
      moduleLoadStartChannel.publish({ filename: 'filename' })
      moduleLoadStartChannel.publish({ request: 'request' })
      moduleLoadStartChannel.publish(undefined)
      moduleLoadStartChannel.publish()
    })

    it('should not call to sendData with core library', () => {
      moduleLoadStartChannel.publish({ request: 'crypto', filename: 'crypto' })
      sinon.assert.notCalled(sendData)
    })

    it('should not call to sendData without node_modules in path', () => {
      const filename = path.join(basepathWithoutNodeModules, 'custom.js')
      moduleLoadStartChannel.publish({ request: 'custom-module', filename })
      sinon.assert.notCalled(sendData)
    })

    it('should not call to sendData without node_modules in file URI', () => {
      const filename = [fileURIWithoutNodeModules, 'custom.js'].join('/')
      moduleLoadStartChannel.publish({ request: 'custom-module', filename })
      sinon.assert.notCalled(sendData)
    })

    it('should not call to sendData without node_modules in path when request does not come in message', () => {
      const filename = path.join(basepathWithoutNodeModules, 'custom.js')
      moduleLoadStartChannel.publish({ filename })
      sinon.assert.notCalled(sendData)
    })

    it('should not call to sendData without node_modules in path when request does not come in message', () => {
      const filename = [fileURIWithoutNodeModules, 'custom.js'].join('/')
      moduleLoadStartChannel.publish({ filename })
      sinon.assert.notCalled(sendData)
    })

    it('should not call to sendData without package.json', () => {
      const request = 'custom-module'
      requirePackageJson.callsFake(function () { throw new Error() })
      const filename = path.join(basepathWithoutNodeModules, 'node_modules', request, 'index.js')
      moduleLoadStartChannel.publish({ request, filename })
      sinon.assert.notCalled(sendData)
    })
    const requests = [
      '../index.js',
      `..${path.sep}index.js`,
      './index.js', `.${path.sep}index.js`,
      path.join(basepathWithoutNodeModules, 'index.js'),
      '/some/absolute/path/index.js']
    requests.forEach(request => {
      it(`should not call to sendData with file paths request: ${request}`, () => {
        requirePackageJson.returns({ version: '1.0.0' })
        const filename = path.join(basepathWithoutNodeModules, 'node_modules', 'custom-module', 'index.js')
        moduleLoadStartChannel.publish({ request, filename })
        sinon.assert.notCalled(sendData)
      })
    })

    it('should call sendData', () => {
      const request = 'custom-module'
      requirePackageJson.returns({ version: '1.0.0' })
      const filename = path.join(basepathWithoutNodeModules, 'node_modules', request, 'index.js')
      moduleLoadStartChannel.publish({ request, filename })
      sinon.assert.calledOnce(sendData)
    })

    it('should call sendData with file URI', () => {
      const request = 'custom-module'
      requirePackageJson.returns({ version: '1.0.0' })
      const filename = [fileURIWithoutNodeModules, 'node_modules', request, 'index.js'].join('/')
      moduleLoadStartChannel.publish({ request, filename })
      sinon.assert.calledOnce(sendData)
    })

    it('should call sendData with computed request from file URI when it does not come in message', () => {
      const request = 'custom-module'
      const packageVersion = '1.0.0'
      requirePackageJson.returns({ version: packageVersion })
      const filename = [fileURIWithoutNodeModules, 'node_modules', request, 'index.js'].join('/')
      moduleLoadStartChannel.publish({ filename })
      const expectedDependencies = {
        dependencies: [
          { name: request, version: packageVersion },
        ],
      }
      sinon.assert.calledOnceWithMatch(
        sendData,
        config,
        application,
        host,
        'app-dependencies-loaded',
        expectedDependencies
      )
    })

    it('should call sendData with computed request from file path when it does not come in message', () => {
      const request = 'custom-module'
      const packageVersion = '1.0.0'
      requirePackageJson.returns({ version: packageVersion })
      const filename = [fileURIWithoutNodeModules, 'node_modules', request, 'index.js'].join('/')
      moduleLoadStartChannel.publish({ filename })
      const expectedDependencies = {
        dependencies: [
          { name: request, version: packageVersion },
        ],
      }
      sinon.assert.calledOnceWithMatch(
        sendData,
        config,
        application,
        host,
        'app-dependencies-loaded',
        expectedDependencies
      )
    })

    it('should call sendData with computed request from filename with scope when it does not come in message', () => {
      const request = '@scope/custom-module'
      const packageVersion = '1.0.0'
      requirePackageJson.returns({ version: packageVersion })
      const filename = 'file:' + path.sep + path.sep +
        path.join(basepathWithoutNodeModules, 'node_modules', request, 'index.js')
      moduleLoadStartChannel.publish({ filename })
      const expectedDependencies = {
        dependencies: [
          { name: request, version: packageVersion },
        ],
      }
      sinon.assert.calledOnceWithMatch(
        sendData,
        config,
        application,
        host,
        'app-dependencies-loaded',
        expectedDependencies
      )
    })

    it('should only include one copy of each dependency, regardless of how many of its files are loaded', () => {
      const moduleName = 'custom-module'
      const packageVersion = '1.0.0'
      requirePackageJson.returns({ version: packageVersion })
      const filename1 = [fileURIWithoutNodeModules, 'node_modules', moduleName, 'index1.js'].join('/')
      const filename2 = [fileURIWithoutNodeModules, 'node_modules', moduleName, 'index2.js'].join('/')
      moduleLoadStartChannel.publish({ request: moduleName, filename: filename1 })
      moduleLoadStartChannel.publish({ request: moduleName, filename: filename2 })
      const expectedDependencies = {
        dependencies: [
          { name: moduleName, version: packageVersion },
        ],
      }
      sinon.assert.calledOnceWithMatch(
        sendData,
        config,
        application,
        host,
        'app-dependencies-loaded',
        expectedDependencies
      )
    })

    it('should include two dependencies when they are in different paths', () => {
      const moduleName = 'custom-module'
      const packageVersion = '1.0.0'
      const nestedPackageVersion = '0.5.0'
      const firstLevelDependency = [fileURIWithoutNodeModules, 'node_modules', moduleName, 'index1.js'].join('/')
      const nestedDependency =
        [fileURIWithoutNodeModules, 'node_modules', 'dependency', 'node_modules', moduleName, 'index1.js'].join('/')

      requirePackageJson.callsFake(function (dependencyPath) {
        if (dependencyPath.includes(path.join('node_modules', 'dependency', 'node_modules'))) {
          return { version: nestedPackageVersion }
        } else {
          return { version: packageVersion }
        }
      })

      moduleLoadStartChannel.publish({ request: moduleName, filename: firstLevelDependency })
      moduleLoadStartChannel.publish({ request: moduleName, filename: nestedDependency })

      const expectedDependencies1 = {
        dependencies: [
          { name: moduleName, version: packageVersion },
        ],
      }
      const expectedDependencies2 = {
        dependencies: [
          { name: moduleName, version: nestedPackageVersion },
        ],
      }
      sinon.assert.calledTwice(sendData)

      sinon.assert.calledWith(
        sendData.firstCall,
        config,
        application,
        host,
        'app-dependencies-loaded',
        expectedDependencies1
      )

      sinon.assert.calledWith(
        sendData.secondCall,
        config,
        application,
        host,
        'app-dependencies-loaded',
        expectedDependencies2
      )
    })

    it('should include only one dependency when they are in different paths but the version number is the same', () => {
      const moduleName = 'custom-module'
      const packageVersion = '1.0.0'
      const firstLevelDependency = [fileURIWithoutNodeModules, 'node_modules', moduleName, 'index1.js'].join('/')
      const nestedDependency =
        [fileURIWithoutNodeModules, 'node_modules', 'dependency', 'node_modules', moduleName, 'index1.js'].join('/')

      requirePackageJson.callsFake(function () {
        return { version: packageVersion }
      })

      moduleLoadStartChannel.publish({ request: moduleName, filename: firstLevelDependency })
      moduleLoadStartChannel.publish({ request: moduleName, filename: nestedDependency })

      const expectedDependencies = {
        dependencies: [
          { name: moduleName, version: packageVersion },
        ],
      }
      sinon.assert.calledOnceWithMatch(
        sendData,
        config,
        application,
        host,
        'app-dependencies-loaded',
        expectedDependencies
      )
    })

    it('should call sendData only once with duplicated dependency', () => {
      const request = 'custom-module'
      requirePackageJson.returns({ version: '1.0.0' })
      const filename = path.join(basepathWithoutNodeModules, 'node_modules', request, 'index.js')
      moduleLoadStartChannel.publish({ request, filename })
      moduleLoadStartChannel.publish({ request, filename })
      moduleLoadStartChannel.publish({ request, filename })
      sinon.assert.calledOnce(sendData)
    })

    it('should call sendData twice with more than 2000 dependencies', (done) => {
      const requestPrefix = 'custom-module'
      requirePackageJson.returns({ version: '1.0.0' })
      const timeouts = []
      let atLeastOneTimeout = false
      global.setImmediate = function (callback) {
        atLeastOneTimeout = true
        const timeout = originalSetImmediate(function (...args) {
          const cbResult = callback.apply(this, args)
          timeouts.splice(timeouts.indexOf(timeout), 1)
          return cbResult
        })
        timeouts.push(timeout)
        return timeout
      }
      for (let i = 0; i < 2200; i++) {
        const request = requestPrefix + i
        const filename = path.join(basepathWithoutNodeModules, 'node_modules', request, 'index.js')
        moduleLoadStartChannel.publish({ request, filename })
      }
      const interval = setInterval(() => {
        if (atLeastOneTimeout && timeouts.length === 0) {
          clearInterval(interval)
          sinon.assert.calledTwice(sendData)
          done()
        }
      })
    })
  })

  describe('with configuration', () => {
    const config = {
      telemetry: {
        DD_TELEMETRY_DEPENDENCY_COLLECTION_ENABLED: false,
      },
    }
    const application = 'test'
    const host = 'host'
    const basepathWithoutNodeModules = process.cwd().replace(/node_modules/g, 'nop')

    let dependencies
    let sendData
    let requirePackageJson
    let getRetryData
    let updateRetryData

    beforeEach(() => {
      requirePackageJson = sinon.stub()
      sendData = sinon.stub()
      getRetryData = sinon.stub()
      updateRetryData = sinon.stub()
      dependencies = proxyquire('../../src/telemetry/dependencies', {
        './index': { getRetryData, updateRetryData },
        './send-data': { sendData },
        '../require-package-json': requirePackageJson,
      })
      global.setImmediate = setImmediate2

      dependencies.start(config, application, host, getRetryData, updateRetryData)

      // force first publish to load cached requires
      moduleLoadStartChannel.publish({}) // called once here
      const request = 'custom-module'
      requirePackageJson.returns({ version: '1.0.0' })
      const filename = path.join(basepathWithoutNodeModules, 'node_modules', request, 'index.js')
      moduleLoadStartChannel.publish({ request, filename }) // called again here
    })

    afterEach(() => {
      dependencies.stop()
      sendData.reset()
      getRetryData.reset()
      updateRetryData.reset()
      global.setImmediate = originalSetImmediate
    })

    it('should not call sendData for modules not captured in the initial load', done => {
      setTimeout(() => {
        // using sendData.callCount wasn't working properly
        const timesCalledBeforeLazyLoad = sendData.getCalls().length

        const request = 'custom-module2'
        const filename = path.join(basepathWithoutNodeModules, 'node_modules', request, 'index.js')
        moduleLoadStartChannel.publish({ request, filename }) // should not be called here

        assert.strictEqual(sendData.getCalls().length, timesCalledBeforeLazyLoad)
        done()
      }, 5) // simulate lazy-loaded dependency, small ms delay to be safe
    })
  })

  describe('on failed request', () => {
    const config = {}
    const application = 'test'
    const host = 'host'
    const basepathWithoutNodeModules = process.cwd().replace(/node_modules/g, 'nop')
    let dependencies
    let sendData
    let requirePackageJson
    let capturedRequestType
    let getRetryData
    let updateRetryData

    beforeEach(() => {
      requirePackageJson = sinon.stub()
      sendData = (config, application, host, reqType, payload, cb = () => {}) => {
        capturedRequestType = reqType
        // Simulate an HTTP error by calling the callback with an error
        cb(new Error('HTTP request error'), {
          payload,
          reqType: 'app-integrations-change',
        })
      }
      getRetryData = sinon.stub()
      updateRetryData = sinon.stub()
      dependencies = proxyquire('../../src/telemetry/dependencies', {
        './send-data': { sendData },
        '../require-package-json': requirePackageJson,
      })
      global.setImmediate = setImmediate2

      dependencies.start(config, application, host, getRetryData, updateRetryData)

      // force first publish to load cached requires
      moduleLoadStartChannel.publish({})
    })

    afterEach(() => {
      dependencies.stop()
      getRetryData.reset()
      updateRetryData.reset()
      global.setImmediate = originalSetImmediate
    })

    it('should update retry data', () => {
      const request = 'custom-module'
      requirePackageJson.returns({ version: '1.0.0' })
      const filename = path.join(basepathWithoutNodeModules, 'node_modules', request, 'index.js')
      moduleLoadStartChannel.publish({ request, filename })
      // sinon.assert.calledOnce(getRetryData)
      assert.strictEqual(capturedRequestType, 'app-dependencies-loaded')
      // sinon.assert.calledOnce(sendData)
      // sinon.assert.calledOnce(updateRetryData)
    })

    it('should create batch request', () => {
      let request = 'custom-module'
      requirePackageJson.returns({ version: '1.0.0' })
      let filename = path.join(basepathWithoutNodeModules, 'node_modules', request, 'index.js')
      moduleLoadStartChannel.publish({ request, filename })
      sinon.assert.calledOnce(getRetryData)
      assert.strictEqual(capturedRequestType, 'app-dependencies-loaded')
      sinon.assert.calledOnce(updateRetryData)

      getRetryData.returns({
        request_type: 'app-integrations-change',
        payload: {
          integrations: [{
            name: 'zoo1',
            enabled: true,
            auto_enabled: true,
          }],
        },

      })

      request = 'even-more-custom-module'
      requirePackageJson.returns({ version: '1.0.0' })
      filename = path.join(basepathWithoutNodeModules, 'node_modules', request, 'index.js')
      moduleLoadStartChannel.publish({ request, filename })
      sinon.assert.calledTwice(getRetryData)
      assert.strictEqual(capturedRequestType, 'message-batch')
      sinon.assert.calledTwice(updateRetryData)
    })
  })

  describe('metadata', () => {
    const application = 'test'
    const host = 'host'
    const basepathWithoutNodeModules = process.cwd().replace(/node_modules/g, 'nop')
    const registered = { type: 'reachability', value: '{"id":"GHSA-35jh-r3h4-6jhm","reached":[]}' }
    const reached = {
      type: 'reachability',
      value: '{"id":"GHSA-35jh-r3h4-6jhm","reached":[{"path":"app.js","symbol":"render","line":3}]}',
    }
    let dependencies
    let sendData
    let requirePackageJson

    function start (collectionEnabled = true) {
      const config = { telemetry: { DD_TELEMETRY_DEPENDENCY_COLLECTION_ENABLED: collectionEnabled } }
      dependencies.start(config, application, host, sinon.stub(), sinon.stub())
      // force first publish to load cached requires
      moduleLoadStartChannel.publish({})
      requirePackageJson.returns({ version: '1.0.0' })
    }

    function loadModule (request) {
      const filename = path.join(basepathWithoutNodeModules, 'node_modules', request, 'index.js')
      moduleLoadStartChannel.publish({ request, filename })
    }

    function sentDependencies () {
      return sendData.getCalls().map(call => call.args[4].dependencies)
    }

    beforeEach(() => {
      requirePackageJson = sinon.stub()
      sendData = sinon.stub()
      dependencies = proxyquire('../../src/telemetry/dependencies', {
        './send-data': { sendData },
        '../require-package-json': requirePackageJson,
      })
      global.setImmediate = setImmediate2
    })

    afterEach(() => {
      dependencies.stop()
      global.setImmediate = originalSetImmediate
    })

    it('should not report metadata until it is enabled', () => {
      start()
      loadModule('custom-module')

      assert.deepStrictEqual(sentDependencies(), [[{ name: 'custom-module', version: '1.0.0' }]])
    })

    it('should report empty metadata once it is enabled', () => {
      dependencies.enableMetadata()
      start()
      loadModule('custom-module')

      assert.deepStrictEqual(sentDependencies(), [[{ name: 'custom-module', version: '1.0.0', metadata: [] }]])
    })

    it('should report empty metadata for dependencies detected in the same tick it is enabled', async () => {
      global.setImmediate = originalSetImmediate
      start()
      loadModule('custom-module')
      dependencies.enableMetadata()
      await new Promise(resolve => setImmediate(resolve))

      assert.deepStrictEqual(sentDependencies(), [[{ name: 'custom-module', version: '1.0.0', metadata: [] }]])
    })

    it('should send only the updated dependency, with its complete current metadata', () => {
      dependencies.enableMetadata()
      start()
      loadModule('custom-module')
      loadModule('other-module')
      dependencies.setDependencyMetadata('custom-module', '1.0.0', [registered])
      dependencies.setDependencyMetadata('custom-module', '1.0.0', [reached])

      assert.deepStrictEqual(sentDependencies(), [
        [{ name: 'custom-module', version: '1.0.0', metadata: [] }],
        [{ name: 'other-module', version: '1.0.0', metadata: [] }],
        [{ name: 'custom-module', version: '1.0.0', metadata: [registered] }],
        [{ name: 'custom-module', version: '1.0.0', metadata: [reached] }],
      ])
    })

    it('should keep the metadata of a dependency detected after its metadata was set', () => {
      dependencies.enableMetadata()
      start()
      dependencies.setDependencyMetadata('custom-module', '1.0.0', [registered])
      loadModule('custom-module')

      assert.deepStrictEqual(sentDependencies(), [
        [{ name: 'custom-module', version: '1.0.0', metadata: [registered] }],
        [{ name: 'custom-module', version: '1.0.0', metadata: [registered] }],
      ])
    })

    it('should send a dependency once when it is detected and updated in the same tick', async () => {
      global.setImmediate = originalSetImmediate
      dependencies.enableMetadata()
      start()
      loadModule('custom-module')
      dependencies.setDependencyMetadata('custom-module', '1.0.0', [registered])
      await new Promise(resolve => setImmediate(resolve))

      assert.deepStrictEqual(sentDependencies(), [
        [{ name: 'custom-module', version: '1.0.0', metadata: [registered] }],
      ])
    })

    it('should send at most 100 metadata entries per dependency', () => {
      const metadata = Array.from({ length: 101 }, (_, index) => ({ type: 'reachability', value: String(index) }))
      dependencies.enableMetadata()
      start()
      dependencies.setDependencyMetadata('custom-module', '1.0.0', metadata.slice(0, 100))
      dependencies.setDependencyMetadata('custom-module', '1.0.0', metadata)

      const [[accepted], [truncated]] = sentDependencies()
      assert.deepStrictEqual(accepted.metadata, metadata.slice(0, 100))
      assert.deepStrictEqual(truncated.metadata, metadata.slice(0, 100))
    })

    it('should not report metadata when dependency collection is disabled', () => {
      dependencies.enableMetadata()
      start(false)
      // Dependencies from the initial load are sent even when collection is disabled.
      loadModule('custom-module')
      dependencies.setDependencyMetadata('custom-module', '1.0.0', [registered])

      assert.deepStrictEqual(sentDependencies(), [[{ name: 'custom-module', version: '1.0.0' }]])
    })

    it('should ignore metadata set before start', () => {
      dependencies.enableMetadata()
      dependencies.setDependencyMetadata('custom-module', '1.0.0', [registered])
      start()
      loadModule('custom-module')

      assert.deepStrictEqual(sentDependencies(), [[{ name: 'custom-module', version: '1.0.0', metadata: [] }]])
    })

    it('should ignore metadata while it is not enabled', () => {
      start()
      dependencies.setDependencyMetadata('custom-module', '1.0.0', [registered])
      loadModule('custom-module')

      assert.deepStrictEqual(sentDependencies(), [[{ name: 'custom-module', version: '1.0.0' }]])
    })

    it('should not keep metadata from before stop', () => {
      dependencies.enableMetadata()
      start()
      dependencies.setDependencyMetadata('custom-module', '1.0.0', [registered])
      dependencies.stop()
      sendData.resetHistory()

      start()
      loadModule('custom-module')

      assert.deepStrictEqual(sentDependencies(), [[{ name: 'custom-module', version: '1.0.0' }]])
    })

    describe('flush', () => {
      beforeEach(() => {
        global.setImmediate = () => ({ unref () {} })
      })

      it('should send every pending dependency right away, in batches of 2000', () => {
        start()
        for (let index = 0; index < 2001; index++) loadModule(`custom-module${index}`)

        dependencies.flush()

        assert.deepStrictEqual(sentDependencies().map(sent => sent.length), [2000, 1])
      })

      it('should send nothing without pending dependencies or after stop', () => {
        start()
        dependencies.flush()
        loadModule('custom-module')
        dependencies.stop()
        dependencies.flush()

        sinon.assert.notCalled(sendData)
      })
    })
  })
})
