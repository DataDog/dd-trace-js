'use strict'

const assert = require('node:assert/strict')

const { after, before, beforeEach, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')
require('../../setup/mocha')

const { canEmulateWindowsPaths, windowsPathStubs } = require('./utils')

const parsedSourceMap = {
  version: 3,
  file: 'index.js',
  sourceRoot: '',
  sources: ['index.ts'],
  names: [],
  mappings: ';AAAA,MAAM,UAAU,GAAG,IAAI,CAAC;AACxB,OAAO,CAAC,GAAG,CAAC,UAAU,CAAC,CAAC',
}
const url = 'file:///foo/index.js'
const sourceMapURL = 'index.map.js'
const rawSourceMap = JSON.stringify(parsedSourceMap)
const inlineSourceMap = `data:application/json;base64,${Buffer.from(rawSourceMap).toString('base64')}`

describe('source map utils', function () {
  let loadSourceMap, loadSourceMapSync, getGeneratedPosition, getOriginalPosition, readFileSync, readFile

  describe('basic', function () {
    beforeEach(function () {
      readFileSync = sinon.stub().returns(rawSourceMap)
      readFile = sinon.stub().resolves(rawSourceMap)

      const sourceMaps = proxyquire('../../../src/debugger/devtools_client/source-maps', {
        fs: { readFileSync },
        'fs/promises': { readFile },
      })

      loadSourceMap = sourceMaps.loadSourceMap
      loadSourceMapSync = sourceMaps.loadSourceMapSync
      getGeneratedPosition = sourceMaps.getGeneratedPosition
    })

    describe('loadSourceMap', function () {
      it('should return parsed inline source map', async function () {
        const sourceMap = await loadSourceMap(url, inlineSourceMap)
        assert.deepStrictEqual(sourceMap, parsedSourceMap)
        sinon.assert.notCalled(readFile)
      })

      it('should throw is inline source map is invalid', function (done) {
        loadSourceMap(url, inlineSourceMap.slice(0, -10))
          .then(() => {
            done(new Error('Should not resolve promise'))
          })
          .catch(() => {
            done()
          })
      })

      it('should return parsed source map', async function () {
        const sourceMap = await loadSourceMap(url, sourceMapURL)
        assert.deepStrictEqual(sourceMap, parsedSourceMap)
        sinon.assert.calledOnceWithExactly(readFile, '/foo/index.map.js', 'utf8')
      })
    })

    describe('loadSourceMapSync', function () {
      it('should return parsed inline source map', function () {
        const sourceMap = loadSourceMapSync(url, inlineSourceMap)
        assert.deepStrictEqual(sourceMap, parsedSourceMap)
        sinon.assert.notCalled(readFileSync)
      })

      it('should throw if inline source map is invalid', function () {
        assert.throws(() => {
          loadSourceMapSync(url, inlineSourceMap.slice(0, -10))
        })
      })

      it('should return parsed inline source map for a script URL without a file path', function () {
        // On POSIX, a file URL with a host other than `localhost` has no file path
        const sourceMap = loadSourceMapSync('file://server/share/index.js', inlineSourceMap)
        assert.deepStrictEqual(sourceMap, parsedSourceMap)
      })

      it('should return parsed source map', function () {
        const sourceMap = loadSourceMapSync(url, sourceMapURL)
        assert.deepStrictEqual(sourceMap, parsedSourceMap)
        sinon.assert.calledOnceWithExactly(readFileSync, '/foo/index.map.js', 'utf8')
      })
    })

    describe('getGeneratedPosition', function () {
      const source = parsedSourceMap.sources[0]
      const line = 1

      it('should return expected line for inline source map', async function () {
        const pos = await getGeneratedPosition(url, source, line, sourceMapURL)
        assert.deepStrictEqual(pos, { line: 2, column: 0, lastColumn: 5 })
      })

      it('should return expected line for non-inline source map', async function () {
        const pos = await getGeneratedPosition(url, source, line, inlineSourceMap)
        assert.deepStrictEqual(pos, { line: 2, column: 0, lastColumn: 5 })
      })
    })
  })

  describe('script file URLs', function () {
    const source = parsedSourceMap.sources[0]

    /**
     * @param {object} [stubs] - Additional proxyquire stubs for the source maps module
     */
    function setup (stubs = {}) {
      readFile = sinon.stub().resolves(rawSourceMap)

      const sourceMaps = proxyquire('../../../src/debugger/devtools_client/source-maps', {
        ...stubs,
        'fs/promises': { readFile },
      })

      getGeneratedPosition = sourceMaps.getGeneratedPosition
      getOriginalPosition = sourceMaps.getOriginalPosition
    }

    describe('with percent-encoded characters', function () {
      // The file URL encodes the space in the directory name as `%20`
      const scriptUrl = 'file:///foo%20bar/index.js'

      beforeEach(function () {
        setup()
      })

      it('should read the source map from the decoded path in getGeneratedPosition', async function () {
        const pos = await getGeneratedPosition(scriptUrl, source, 1, sourceMapURL)
        assert.deepStrictEqual(pos, { line: 2, column: 0, lastColumn: 5 })
        sinon.assert.calledOnceWithExactly(readFile, '/foo bar/index.map.js', 'utf8')
      })

      it('should read the source map from the decoded path in getOriginalPosition', async function () {
        const pos = await getOriginalPosition(scriptUrl, 2, 0, sourceMapURL)
        assert.deepStrictEqual(pos, { source, line: 1, column: 0, name: null })
        sinon.assert.calledOnceWithExactly(readFile, '/foo bar/index.map.js', 'utf8')
      })

      it('should decode the source map URL', async function () {
        // Compilers percent-encode the source map URL, as they would for a file named `index bar.map.js`
        const pos = await getGeneratedPosition(scriptUrl, source, 1, 'index%20bar.map.js')
        assert.deepStrictEqual(pos, { line: 2, column: 0, lastColumn: 5 })
        sinon.assert.calledOnceWithExactly(readFile, '/foo bar/index bar.map.js', 'utf8')
      })

      it('should keep reserved URL characters that compilers leave unencoded in the source map URL', async function () {
        // TypeScript encodes a space as `%20` but leaves `#` as is
        await getGeneratedPosition(scriptUrl, source, 1, 'index%20#1.map.js')
        sinon.assert.calledOnceWithExactly(readFile, '/foo bar/index #1.map.js', 'utf8')
      })

      it('should keep a `%` that does not start an escape sequence in the source map URL', async function () {
        await getGeneratedPosition(scriptUrl, source, 1, '100%.map.js')
        sinon.assert.calledOnceWithExactly(readFile, '/foo bar/100%.map.js', 'utf8')
      })

      it('should read the source map from an absolute source map path', async function () {
        // TypeScript writes an absolute path when `mapRoot` is absolute
        await getGeneratedPosition(scriptUrl, source, 1, '/maps/index.map.js')
        sinon.assert.calledOnceWithExactly(readFile, '/maps/index.map.js', 'utf8')
      })
    })

    describe('on Windows', function () {
      const scriptUrl = 'file:///C:/foo%20bar/index.js'

      before(function () {
        if (!canEmulateWindowsPaths) this.skip()
      })

      beforeEach(function () {
        setup(windowsPathStubs)
      })

      it('should read the source map from the Windows path in getGeneratedPosition', async function () {
        const pos = await getGeneratedPosition(scriptUrl, source, 1, sourceMapURL)
        assert.deepStrictEqual(pos, { line: 2, column: 0, lastColumn: 5 })
        sinon.assert.calledOnceWithExactly(readFile, 'C:\\foo bar\\index.map.js', 'utf8')
      })

      it('should read the source map from the Windows path in getOriginalPosition', async function () {
        const pos = await getOriginalPosition(scriptUrl, 2, 0, sourceMapURL)
        assert.deepStrictEqual(pos, { source, line: 1, column: 0, name: null })
        sinon.assert.calledOnceWithExactly(readFile, 'C:\\foo bar\\index.map.js', 'utf8')
      })

      it('should read the source map from a UNC path', async function () {
        const pos = await getGeneratedPosition('file://server/share/foo%20bar/index.js', source, 1, sourceMapURL)
        assert.deepStrictEqual(pos, { line: 2, column: 0, lastColumn: 5 })
        sinon.assert.calledOnceWithExactly(readFile, '\\\\server\\share\\foo bar\\index.map.js', 'utf8')
      })

      it('should read the source map from an absolute source map path on another drive', async function () {
        // TypeScript writes an absolute path when `mapRoot` is absolute
        await getGeneratedPosition(scriptUrl, source, 1, 'D:/maps/index.map.js')
        sinon.assert.calledOnceWithExactly(readFile, 'D:\\maps\\index.map.js', 'utf8')
      })
    })
  })

  describe('cache', function () {
    let clock

    function setup () {
      clock = sinon.useFakeTimers({
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      })
      readFileSync = sinon.stub().returns(rawSourceMap)
      readFile = sinon.stub().resolves(rawSourceMap)

      const sourceMaps = proxyquire('../../../src/debugger/devtools_client/source-maps', {
        fs: { readFileSync },
        'fs/promises': { readFile },
      })

      loadSourceMap = sourceMaps.loadSourceMap
      loadSourceMapSync = sourceMaps.loadSourceMapSync
    }

    function teardown () {
      clock.restore()
    }

    describe('loadSourceMap', function () {
      before(setup)

      after(teardown)

      it('should read from disk on the fist call', async function () {
        const sourceMap = await loadSourceMap(url, sourceMapURL)
        assert.deepStrictEqual(sourceMap, parsedSourceMap)
        assert.strictEqual(readFile.callCount, 1)
      })

      it('should not read from disk on the second call', async function () {
        const sourceMap = await loadSourceMap(url, sourceMapURL)
        assert.deepStrictEqual(sourceMap, parsedSourceMap)
        assert.strictEqual(readFile.callCount, 1)
      })

      it('should clear cache after 5 seconds', async function () {
        clock.tick(5_000)
        const sourceMap = await loadSourceMap(url, sourceMapURL)
        assert.deepStrictEqual(sourceMap, parsedSourceMap)
        assert.strictEqual(readFile.callCount, 2)
      })
    })

    describe('loadSourceMapSync', function () {
      before(setup)

      after(teardown)

      it('should read from disk on the fist call', function () {
        const sourceMap = loadSourceMapSync(url, sourceMapURL)
        assert.deepStrictEqual(sourceMap, parsedSourceMap)
        assert.strictEqual(readFileSync.callCount, 1)
      })

      it('should not read from disk on the second call', function () {
        const sourceMap = loadSourceMapSync(url, sourceMapURL)
        assert.deepStrictEqual(sourceMap, parsedSourceMap)
        assert.strictEqual(readFileSync.callCount, 1)
      })

      it('should clear cache after 5 seconds', function () {
        clock.tick(5_000)
        const sourceMap = loadSourceMapSync(url, sourceMapURL)
        assert.deepStrictEqual(sourceMap, parsedSourceMap)
        assert.strictEqual(readFileSync.callCount, 2)
      })
    })
  })
})
