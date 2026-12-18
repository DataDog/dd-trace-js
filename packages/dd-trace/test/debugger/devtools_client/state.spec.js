'use strict'

const assert = require('node:assert/strict')
const { inspect } = require('node:util')

const { before, describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const sinon = require('sinon')
require('../../setup/mocha')

const sourceMaps = require('../../../src/debugger/devtools_client/source-maps')
const { canEmulateWindowsPaths, windowsPathStubs } = require('./utils')

/**
 * Get a source map URL that holds the source map.
 *
 * @param {object} sourceMap - The source map to inline
 */
function inlineSourceMap (sourceMap) {
  return `data:application/json;base64,${Buffer.from(JSON.stringify(sourceMap)).toString('base64')}`
}

/**
 * Create a section of an index source map.
 *
 * @param {Array<string | null>} sources - The sources of the section
 * @param {number} line - The line of the generated script that the section starts at
 * @param {object} [fields] - Other fields of the section's map
 */
function section (sources, line, fields) {
  // The mappings map lines 1 and 2 of the first source to lines 1 and 2 of the section
  return { offset: { line, column: 0 }, map: { version: 3, sources, names: [], mappings: 'AAAA;AACA', ...fields } }
}

describe('findScriptFromPartialPath', function () {
  let state

  const cases = [
    ['file:///path/to/foo.js', 'script-id-posix'],
    ['file:///C:/path/to/bar.js', 'script-id-win-slash'],
    // We have no evidence that Chrome DevTools Protocol uses backslashes in paths, but test in case it changes
    ['file:///C:\\path\\to\\baz.js', 'script-id-win-backslash'],
  ]

  before(function () {
    state = proxyquire('../../../src/debugger/devtools_client/state', {
      './source-maps': proxyquire('../../../src/debugger/devtools_client/source-maps', {
        fs: {
          // Mock reading the source map file
          readFileSync: () => JSON.stringify({
            sources: [
              'index.ts',
              'folder/./file.ts',
            ],
          }),
        },
      }),
      './session': {
        '@noCallThru': true,
        on (event, listener) {
          if (event === 'Debugger.scriptParsed') {
            cases.forEach(([url, scriptId]) => {
              listener({ params: { scriptId, url } })
            })

            // Test case for when there's multiple partial matches
            listener({ params: { scriptId: 'should-match', url: 'file:///server/index.js' } })
            listener({ params: { scriptId: 'should-not-match', url: 'file:///index.js' } })

            // Test case for when there's two equal length partial matches
            listener({ params: { scriptId: 'should-not-match-longest-a', url: 'file:///node_modules/foo/index.js' } })
            listener({ params: { scriptId: 'should-match-shortest-a', url: 'file:///foo/index.js' } })
            // The same, but in reverse order to ensure this doesn't influence the result
            listener({ params: { scriptId: 'should-match-shortest-b', url: 'file:///bar/index.js' } })
            listener({ params: { scriptId: 'should-not-match-longest-b', url: 'file:///node_modules/bar/index.js' } })

            // Test case for source maps
            listener({
              params: {
                scriptId: 'should-match-source-mapped',
                url: 'file:///source-mapped/index.js',
                sourceMapURL: 'index.js.map',
              },
            })
          }
        },
        emit () {},
      },
    })
  })

  for (const [url, scriptId] of cases) {
    const filename = url.includes('\\') ? url.split('\\').pop() : url.split('/').pop()
    assert(filename, 'filename must be defined')

    describe(`targeting ${url}`, function () {
      describe('POSIX paths', function () {
        describe('full path matches', function () {
          it('with a "file:" protocol', testPath(`file:///path/to/${filename}`))

          it('with a root slash', testPath(`/path/to/${filename}`))

          it('without a root slash', testPath(`path/to/${filename}`))
        })

        describe('partial path matches', function () {
          it('fewer directories', testPath(`to/${filename}`))

          it('no directories', testPath(filename))
        })

        describe('path contains directory prefix', function () {
          it('prefixed with unknown directory', testPath(`prefix/to/${filename}`))

          it('prefixed with two unknown directories', testPath(`prefix1/prefix2/to/${filename}`))
        })

        describe('case insensitive', function () {
          it('should match if the path is in lowercase', testPath(filename.toLowerCase()))

          it('should match if the path is in uppercase', testPath(filename.toUpperCase()))
        })

        describe('non-matching paths', function () {
          it('should not match if only part of a directory matches (at boundary)',
            testPathNoMatch(`path/o/${filename}`))

          it('should not match if only part of a directory matches (not at boundary)',
            testPathNoMatch(`path/no/${filename}`))

          it('should not match if only part of a directory matches (root)', testPathNoMatch(`o/${filename}`))

          it('should not match if only part of a file matches', testPathNoMatch(filename.slice(1)))
        })
      })

      describe('Windows paths', function () {
        describe('with backslashes', function () {
          describe('full path matches', function () {
            it('with a "file:" protocol', testPath(`file:///C|\\path\\to\\${filename}`))

            it('with a drive letter', testPath(`C:\\path\\to\\${filename}`))

            it('without a drive slash', testPath(`C:path\\to\\${filename}`))
          })

          describe('partial path matches', function () {
            it('fewer directories', testPath(`to\\${filename}`))
          })

          describe('path contains directory prefix', function () {
            it('prefixed with unknown directory', testPath(`prefix\\to\\${filename}`))

            it('prefixed with two unknown directories', testPath(`prefix1\\prefix2\\to\\${filename}`))
          })
        })

        describe('with forward slashes', function () {
          describe('full path matches', function () {
            it('with a "file:" protocol', testPath(`file:///C|/path/to/${filename}`))

            it('with a drive letter', testPath(`C:/path/to/${filename}`))

            it('without a drive slash', testPath(`C:path/to/${filename}`))
          })
        })
      })

      function testPath (path) {
        return function () {
          const result = state.findScriptFromPartialPath(path)
          assert.deepStrictEqual(result, { url, scriptId, sourceMapURL: undefined, source: undefined })
        }
      }
    })
  }

  describe('multiple partial matches', function () {
    it('should match the longest partial match', function () {
      const result = state.findScriptFromPartialPath('server/index.js')
      assert.deepStrictEqual(result, {
        url: 'file:///server/index.js', scriptId: 'should-match', sourceMapURL: undefined, source: undefined,
      })
    })

    it('should match the shorter of two equal length partial matches', function () {
      const result1 = state.findScriptFromPartialPath('foo/index.js')
      assert.deepStrictEqual(result1, {
        url: 'file:///foo/index.js', scriptId: 'should-match-shortest-a', sourceMapURL: undefined, source: undefined,
      })

      const result2 = state.findScriptFromPartialPath('bar/index.js')
      assert.deepStrictEqual(result2, {
        url: 'file:///bar/index.js', scriptId: 'should-match-shortest-b', sourceMapURL: undefined, source: undefined,
      })
    })
  })

  describe('source maps', function () {
    it('should match the source map path', function () {
      const result = state.findScriptFromPartialPath('source-mapped/index.ts')
      assert.deepStrictEqual(result, {
        url: 'file:///source-mapped/index.js',
        scriptId: 'should-match-source-mapped',
        sourceMapURL: 'index.js.map',
        source: 'index.ts',
      })
    })

    it('should normalize relative source paths', function () {
      const result = state.findScriptFromPartialPath('source-mapped/folder/./file.ts')
      assert.deepStrictEqual(result, {
        url: 'file:///source-mapped/index.js',
        scriptId: 'should-match-source-mapped',
        sourceMapURL: 'index.js.map',
        source: 'folder/file.ts',
      })
    })

    describe('script file URLs', function () {
      /**
       * Create a state instance that has loaded a single script whose source map is only readable from
       * `sourceMapPath`, the way a real file system would only find it at its actual path.
       *
       * @param {string} url - The URL of the generated script
       * @param {string} sourceMapPath - The file path of the source map
       * @param {object} [stubs] - Additional proxyquire stubs for the state and source maps modules
       * @returns {object} - The state module
       */
      function createState (url, sourceMapPath, stubs = {}) {
        return proxyquire('../../../src/debugger/devtools_client/state', {
          ...stubs,
          './source-maps': proxyquire('../../../src/debugger/devtools_client/source-maps', {
            ...stubs,
            fs: {
              readFileSync (/** @type {string} */ path) {
                if (path !== sourceMapPath) throw new Error(`ENOENT: no such file or directory, open '${path}'`)
                return JSON.stringify({ sources: ['../src/index.ts'] })
              },
            },
          }),
          './session': {
            '@noCallThru': true,
            on (event, listener) {
              if (event === 'Debugger.scriptParsed') {
                listener({ params: { scriptId: 'script-id', url, sourceMapURL: 'index.js.map' } })
              }
            },
            emit () {},
          },
          './log': {
            error: () => {},
          },
        })
      }

      it('should load the source map of a script in a directory with percent-encoded characters', function () {
        // The file URL encodes the space in the directory name as `%20`
        const url = 'file:///app%20dir/dist/index.js'
        const state = createState(url, '/app dir/dist/index.js.map')
        const expected = {
          url,
          scriptId: 'script-id',
          sourceMapURL: 'index.js.map',
          source: '../src/index.ts',
        }

        assert.deepStrictEqual(state.findScriptFromPartialPath('src/index.ts'), expected)
        assert.deepStrictEqual(state.findScriptFromPartialPath('app dir/src/index.ts'), expected)
      })

      describe('on Windows', function () {
        before(function () {
          if (!canEmulateWindowsPaths) this.skip()
        })

        it('should load the source map of a script', function () {
          const url = 'file:///C:/app%20dir/dist/index.js'
          const state = createState(url, 'C:\\app dir\\dist\\index.js.map', windowsPathStubs)
          const expected = {
            url,
            scriptId: 'script-id',
            sourceMapURL: 'index.js.map',
            source: '../src/index.ts',
          }

          assert.deepStrictEqual(state.findScriptFromPartialPath('src/index.ts'), expected)
          assert.deepStrictEqual(state.findScriptFromPartialPath('src\\index.ts'), expected)
          assert.deepStrictEqual(state.findScriptFromPartialPath('C:\\app dir\\src\\index.ts'), expected)
        })
      })
    })
  })

  describe('percent-encoded paths', function () {
    /**
     * Create a state instance that has loaded the given scripts. A partial path can also match a script by its file
     * name alone, so some tests load a decoy script with the same file name, which wins if the intended script doesn't
     * match the whole path.
     *
     * @param {object[]} scripts - The `Debugger.scriptParsed` event parameters of each script
     * @param {string[] | Record<string, string[]>} [sources] - The `sources` of every source map, or of each source map
     *   by its URL
     * @returns {object} - The state module
     */
    function createState (scripts, sources = []) {
      return proxyquire('../../../src/debugger/devtools_client/state', {
        './source-maps': {
          loadSourceMapSync: (url, sourceMapURL) => ({
            sources: Array.isArray(sources) ? sources : sources[sourceMapURL],
          }),
        },
        './session': {
          '@noCallThru': true,
          on (event, listener) {
            if (event === 'Debugger.scriptParsed') {
              for (const params of scripts) listener({ params })
            }
          },
          emit () {},
        },
      })
    }

    it('should match a script by its decoded file path', function () {
      // V8 encodes the space and the non-ASCII characters
      const url = 'file:///app%20dir/%C3%A6/index.js'
      const state = createState([
        { scriptId: 'script-id', url },
        { scriptId: 'decoy', url: 'file:///index.js' },
      ])

      assert.deepStrictEqual(state.findScriptFromPartialPath('app dir/æ/index.js'), {
        url,
        scriptId: 'script-id',
        sourceMapURL: undefined,
        source: undefined,
      })
    })

    it('should match a probe given as a percent-encoded file URL', function () {
      const url = 'file:///app%20dir/index.mjs'
      const state = createState([
        { scriptId: 'script-id', url },
        { scriptId: 'decoy', url: 'file:///index.mjs' },
      ])

      assert.strictEqual(state.findScriptFromPartialPath(url)?.scriptId, 'script-id')
    })

    it('should keep the query and fragment of a file URL encoded', function () {
      // Each URL loads a distinct ES module, even though their queries and fragments decode to the same strings
      const literal = 'file:///app%20dir/task.mjs?variant=a#x'
      const encoded = 'file:///app%20dir/task.mjs?variant=%61#%78'
      const state = createState([
        { scriptId: 'literal', url: literal },
        { scriptId: 'encoded', url: encoded },
      ])

      assert.strictEqual(state.findScriptFromPartialPath(literal)?.scriptId, 'literal')
      assert.strictEqual(state.findScriptFromPartialPath(encoded)?.scriptId, 'encoded')
    })

    it('should match a path that lowercases differently as a whole than one character at a time', function () {
      // Lowercased as a whole, `ΟΣ` becomes `ος`, but one character at a time, it becomes `οσ`
      const url = 'file:///app/%CE%9F%CE%A3/index.mjs'
      const state = createState([
        { scriptId: 'script-id', url },
        { scriptId: 'decoy', url: 'file:///index.mjs' },
      ])

      assert.strictEqual(state.findScriptFromPartialPath(url)?.scriptId, 'script-id')
      assert.strictEqual(state.findScriptFromPartialPath('/app/ΟΣ/index.mjs')?.scriptId, 'script-id')
    })

    it('should match a letter outside the Basic Multilingual Plane case-insensitively', function () {
      // `𐐀` lowercases to `𐐨`, but each of them spans two UTF-16 code units
      const state = createState([
        // A `sourceURL` comment can give a script a literal file URL
        { scriptId: 'literal', url: 'file:///app/literal/𐐨.mjs' },
        { scriptId: 'encoded', url: 'file:///app/encoded/%F0%90%90%A8.mjs' },
      ])

      assert.strictEqual(state.findScriptFromPartialPath('literal/𐐀.mjs')?.scriptId, 'literal')
      assert.strictEqual(state.findScriptFromPartialPath('encoded/𐐀.mjs')?.scriptId, 'encoded')
    })

    it('should match a script by the host of its UNC file URL', function () {
      const state = createState([
        { scriptId: 'server-a', url: 'file://server-a/share/index.js' },
        { scriptId: 'server-b', url: 'file://server-b/share/index.js' },
      ])

      assert.strictEqual(state.findScriptFromPartialPath('\\\\server-b\\share\\index.js')?.scriptId, 'server-b')
    })

    it('should match a percent-encoded source by its decoded path', function () {
      // Turbopack encodes the brackets and parentheses of Next.js dynamic segments and route groups
      const source = '../src/app/%5Bid%5D/%28group%29/route.ts'
      const url = 'file:///app/.next/server/chunk.js'
      const state = createState([
        { scriptId: 'script-id', url, sourceMapURL: 'chunk.js.map' },
        { scriptId: 'decoy', url: 'file:///route.ts' },
      ], [source])

      assert.deepStrictEqual(state.findScriptFromPartialPath('src/app/[id]/(group)/route.ts'), {
        url,
        scriptId: 'script-id',
        sourceMapURL: 'chunk.js.map',
        source,
      })
    })

    it('should match a probe given as a file URL to a source with a query', function () {
      const state = createState([
        { scriptId: 'script-id', url: 'file:///app/dist/index.js', sourceMapURL: 'index.js.map' },
      ], ['../src/test%20file.ts?variant=%61'])

      assert.strictEqual(
        state.findScriptFromPartialPath('file:///app/src/test%20file.ts?variant=%61')?.scriptId,
        'script-id'
      )
    })

    it('should match a source that might be percent-encoded by its literal and decoded path', function () {
      // webpack writes file names as is, so this could be a file named `a%20b.ts` or one named `a b.ts`
      const state = createState([
        { scriptId: 'script-id', url: 'file:///app/index.js', sourceMapURL: 'index.js.map' },
      ], ['src/a%20b.ts'])

      assert.strictEqual(state.findScriptFromPartialPath('src/a%20b.ts')?.scriptId, 'script-id')
      assert.strictEqual(state.findScriptFromPartialPath('src/a b.ts')?.scriptId, 'script-id')
    })

    it('should match a source with a `%` that does not start an escape sequence', function () {
      const state = createState([
        { scriptId: 'script-id', url: 'file:///app/index.js', sourceMapURL: 'index.js.map' },
      ], ['src/100%.ts'])

      assert.strictEqual(state.findScriptFromPartialPath('src/100%.ts')?.scriptId, 'script-id')
    })

    it('should prefer a source whose literal path matches over one whose decoded path does', function () {
      // `src/a%2520b.ts` decodes to the literal path of the other source
      const sameMap = createState([
        { scriptId: 'script-id', url: 'file:///app/index.js', sourceMapURL: 'index.js.map' },
      ], ['src/a%2520b.ts', 'src/a%20b.ts'])
      const laterMap = createState([
        { scriptId: 'decoded', url: 'file:///app/a.js', sourceMapURL: 'a.js.map' },
        { scriptId: 'literal', url: 'file:///app/b.js', sourceMapURL: 'b.js.map' },
      ], { 'a.js.map': ['src/a%2520b.ts'], 'b.js.map': ['src/a%20b.ts'] })

      assert.strictEqual(sameMap.findScriptFromPartialPath('src/a%20b.ts')?.source, 'src/a%20b.ts')
      assert.strictEqual(laterMap.findScriptFromPartialPath('src/a%20b.ts')?.scriptId, 'literal')
    })

    it('should prefer the shorter path of a source over a longer script path when the two tie', function () {
      // Compare the source's own path, not the long URL of the chunk it was bundled into
      const state = createState([
        { scriptId: 'source', url: 'file:///app/.next/server/chunks/ssr/[root]__0a1b2c._.js', sourceMapURL: 'x.map' },
        { scriptId: 'dependency', url: 'file:///app/node_modules/x/src/index.ts' },
      ], ['../../../../src/index.ts'])

      assert.strictEqual(state.findScriptFromPartialPath('src/index.ts')?.scriptId, 'source')
    })

    it('should resolve a source with backslashes', function () {
      const state = createState([
        { scriptId: 'script-id', url: 'file:///app/dist/index.js', sourceMapURL: 'index.js.map' },
        { scriptId: 'decoy', url: 'file:///src/index.ts' },
      ], ['..\\src\\index.ts'])

      assert.strictEqual(state.findScriptFromPartialPath('app/src/index.ts')?.scriptId, 'script-id')
    })
  })

  describe('index source maps', function () {
    /**
     * Create a state instance that has loaded the given scripts and reads their source maps.
     *
     * @param {object[]} scripts - The `Debugger.scriptParsed` event parameters of each script
     * @param {Function} [error] - The `log.error` stub
     * @returns {object} - The state module
     */
    function createState (scripts, error = () => {}) {
      return proxyquire('../../../src/debugger/devtools_client/state', {
        './session': {
          '@noCallThru': true,
          on (event, listener) {
            if (event === 'Debugger.scriptParsed') {
              for (const params of scripts) listener({ params })
            }
          },
          emit () {},
        },
        './log': { error },
      })
    }

    it('should match the sources of every section', function () {
      const url = 'file:///app/dist/chunk.js'
      const sourceMapURL = inlineSourceMap({
        version: 3,
        sections: [section(['../src/a.ts'], 0), section(['../src/./b.ts', '../src/c.ts'], 2)],
      })
      const state = createState([{ scriptId: 'script-id', url, sourceMapURL }])

      for (const [path, source] of [
        ['src/a.ts', '../src/a.ts'],
        ['src/b.ts', '../src/b.ts'],
        ['src/c.ts', '../src/c.ts'],
      ]) {
        assert.deepStrictEqual(state.findScriptFromPartialPath(path), {
          url,
          scriptId: 'script-id',
          sourceMapURL,
          source,
        })
      }
    })

    it('should skip unknown sources', function () {
      const url = 'file:///app/dist/chunk.js'
      const sourceMapURL = inlineSourceMap({
        version: 3,
        sections: [section([null], 0), section(['../src/route.ts'], 2)],
      })
      const state = createState([{ scriptId: 'script-id', url, sourceMapURL }])

      assert.strictEqual(state.findScriptFromPartialPath('src/route.ts')?.scriptId, 'script-id')
    })

    it('should match a percent-encoded source in a section by its decoded path', function () {
      const source = '../src/app/%5Bid%5D/page.tsx'
      const sourceMapURL = inlineSourceMap({
        version: 3,
        sections: [section(['../src/a.ts'], 0), section([source], 2)],
      })
      const state = createState([
        { scriptId: 'script-id', url: 'file:///app/dist/chunk.js', sourceMapURL },
        { scriptId: 'decoy', url: 'file:///page.tsx' },
      ])

      assert.strictEqual(state.findScriptFromPartialPath('src/app/[id]/page.tsx')?.scriptId, 'script-id')
    })

    it('should find the generated position of a source in a later section with its own sourceRoot', async function () {
      const sourceMapURL = inlineSourceMap({
        version: 3,
        sections: [section(['a.ts'], 0), section(['b.ts'], 10, { sourceRoot: 'lib/' })],
      })
      const state = createState([{ scriptId: 'script-id', url: 'file:///app/chunk.js', sourceMapURL }])
      const { url, source } = state.findScriptFromPartialPath('b.ts')

      // Line 2 of `b.ts` is on line 2 of its section, which starts after line 10 of the script
      assert.deepStrictEqual(await sourceMaps.getGeneratedPosition(url, source, 2, sourceMapURL), {
        line: 12,
        column: 0,
        lastColumn: null,
      })
    })

    describe('invalid source maps', function () {
      const message = '[debugger:devtools_client] could not load inline source map for "%s"'
      const invalidSourceMapError = sinon.match.instanceOf(TypeError).and(sinon.match.has(
        'message',
        'Source map has neither sources nor sections that each have a map with sources'
      ))

      it('should log an error for a source map with neither sources nor sections', function () {
        const error = sinon.spy()
        const url = 'file:///app/invalid.js'
        const state = createState([
          { scriptId: 'invalid', url, sourceMapURL: inlineSourceMap({ version: 3, names: [], mappings: 'AAAA' }) },
          { scriptId: 'plain', url: 'file:///app/plain.js' },
        ], error)

        sinon.assert.calledOnceWithExactly(error, message, url, invalidSourceMapError)
        assert.strictEqual(state.findScriptFromPartialPath('app/plain.js')?.scriptId, 'plain')
      })

      it('should log an error and match no sources for a section without a map', function () {
        const error = sinon.spy()
        const url = 'file:///app/chunk.js'
        // ECMA-426 doesn't include the older `url` form of a section, and neither does the `source-map` dependency
        const sourceMapURL = inlineSourceMap({
          version: 3,
          sections: [section(['a.ts'], 0), { offset: { line: 2, column: 0 }, url: 'b.js.map' }],
        })
        const state = createState([{ scriptId: 'script-id', url, sourceMapURL }], error)

        sinon.assert.calledOnceWithExactly(error, message, url, invalidSourceMapError)
        assert.strictEqual(state.findScriptFromPartialPath('a.ts'), null)
      })

      it('should log an error and match no sources for a section with an invalid root', function () {
        const error = sinon.spy()
        const url = 'file:///app/chunk.js'
        // The `source-map` dependency reads `C:` as a URL scheme, so it can't resolve sources against this root
        const sourceMapURL = inlineSourceMap({
          version: 3,
          sections: [section(['a.ts'], 0), section(['b.ts'], 2, { sourceRoot: 'C:\\src' })],
        })
        const state = createState([{ scriptId: 'script-id', url, sourceMapURL }], error)

        sinon.assert.calledOnceWithExactly(error, message, url, sinon.match.instanceOf(TypeError).and(
          sinon.match.has('code', 'ERR_INVALID_URL')
        ))
        assert.strictEqual(state.findScriptFromPartialPath('a.ts'), null)
      })
    })
  })

  describe('source roots', function () {
    /**
     * Create a state instance that has loaded the given scripts and reads their source maps.
     *
     * @param {object[]} scripts - The `Debugger.scriptParsed` event parameters of each script
     * @returns {object} - The state module
     */
    function createState (scripts) {
      return proxyquire('../../../src/debugger/devtools_client/state', {
        './session': {
          '@noCallThru': true,
          on (event, listener) {
            if (event === 'Debugger.scriptParsed') {
              for (const params of scripts) listener({ params })
            }
          },
          emit () {},
        },
      })
    }

    it('should match a source by its path under the root of its map', function () {
      const url = 'file:///app/dist/index.js'
      const sourceMapURL = inlineSourceMap({
        version: 3,
        sourceRoot: '../src',
        sources: ['index.ts'],
        names: [],
        mappings: 'AAAA',
      })
      const state = createState([
        { scriptId: 'script-id', url, sourceMapURL },
        // Without the root, this script would match more of the path than the source does
        { scriptId: 'decoy', url: 'file:///app/node_modules/x/src/index.ts' },
      ])

      assert.deepStrictEqual(state.findScriptFromPartialPath('app/src/index.ts'), {
        url,
        scriptId: 'script-id',
        sourceMapURL,
        source: '../src/index.ts',
      })
    })

    it('should match a source under a percent-encoded root by its decoded path', function () {
      const sourceMapURL = inlineSourceMap({
        version: 3,
        sourceRoot: '../src/app/%5Bid%5D/',
        sources: ['page.tsx'],
        names: [],
        mappings: 'AAAA',
      })
      const state = createState([
        { scriptId: 'script-id', url: 'file:///app/dist/chunk.js', sourceMapURL },
        { scriptId: 'decoy', url: 'file:///page.tsx' },
      ])

      assert.strictEqual(state.findScriptFromPartialPath('src/app/[id]/page.tsx')?.scriptId, 'script-id')
    })

    it('should tell apart sources that only differ in the roots of their sections', async function () {
      const url = 'file:///app/chunk.js'
      const sourceMapURL = inlineSourceMap({
        version: 3,
        sections: [
          section(['index.ts'], 0, { sourceRoot: 'first' }),
          section(['index.ts'], 10, { sourceRoot: 'second/' }),
        ],
      })
      const state = createState([{ scriptId: 'script-id', url, sourceMapURL }])
      const paths = ['first/index.ts', 'second/index.ts']
      const sources = paths.map((path) => state.findScriptFromPartialPath(path).source)

      assert.deepStrictEqual(sources, paths)
      // Line 2 of each source is on line 2 of its section
      const positions = await Promise.all(sources.map((source) => {
        return sourceMaps.getGeneratedPosition(url, source, 2, sourceMapURL)
      }))
      assert.deepStrictEqual(positions, [
        { line: 2, column: 0, lastColumn: null },
        { line: 12, column: 0, lastColumn: null },
      ])
    })
  })

  describe('should abort if the path is', function () {
    it('unknown', testPathNoMatch('this/path/does/not/exist.js'))

    it('undefined', testPathNoMatch(undefined))

    it('an empty string', testPathNoMatch(''))

    it('a slash', testPathNoMatch('/'))

    it('a backslash', testPathNoMatch('\\'))

    it('a Windows drive letter', testPathNoMatch('c:'))

    it('a Windows drive letter with a backslash', testPathNoMatch('c:\\'))
  })

  describe('state', function () {
    it('should be cleared when calling clearState', function () {
      const path = 'server/index.js'

      assert.ok(state._loadedScripts.length > 0, `Expected ${state._loadedScripts.length} > 0`)
      assert.ok(state._scriptUrls.size > 0, `Expected ${state._scriptUrls.size} > 0`)

      const result = state.findScriptFromPartialPath(path)
      assert.ok(typeof result === 'object' && result !== null, `Expected non-null object, got ${inspect(result)}`)

      state.clearState()

      assert.strictEqual(state._loadedScripts.length, 0)
      assert.strictEqual(state._scriptUrls.size, 0)

      const result2 = state.findScriptFromPartialPath(path)
      assert.strictEqual(result2, null)
    })
  })

  function testPathNoMatch (path) {
    return function () {
      const result = state.findScriptFromPartialPath(path)
      assert.strictEqual(result, null)
    }
  }
})

describe('getStackFromCallFrames', function () {
  let state, getOriginalPositionStub

  /**
   * Helper to create a state instance with configurable scripts and source map behavior
   *
   * @param {object} options - Configuration options
   * @param {Array<object>} options.scripts - Scripts to register
   * @param {Function} options.getOriginalPosition - Source map resolution function
   * @param {Function} [options.loadSourceMapSync] - Source map loader function
   * @returns {object} - The state module
   */
  function createState ({ scripts, getOriginalPosition, loadSourceMapSync = () => ({ sources: [] }) }) {
    return proxyquire('../../../src/debugger/devtools_client/state', {
      './source-maps': {
        loadSourceMapSync,
        getOriginalPosition,
      },
      './session': {
        '@noCallThru': true,
        on (event, listener) {
          if (event === 'Debugger.scriptParsed') {
            scripts.forEach(script => listener({ params: script }))
          }
        },
        emit () {},
      },
      './log': {
        warn: () => {},
        error: () => {},
      },
    })
  }

  before(function () {
    getOriginalPositionStub = async function (url, line, column, sourceMapURL) {
      // Mock implementation that returns original positions for source-mapped files
      if (sourceMapURL === 'bundle.js.map') {
        return {
          source: 'src/original.ts',
          line: 42,
          column: 10,
          name: null,
        }
      }
      return { source: null, line: null, column: null, name: null }
    }

    state = createState({
      scripts: [
        // Script without source map
        {
          scriptId: 'script-1',
          url: 'file:///app/plain.js',
        },
        // Script with source map
        {
          scriptId: 'script-2',
          url: 'file:///app/bundle.js',
          sourceMapURL: 'bundle.js.map',
        },
      ],
      getOriginalPosition: getOriginalPositionStub,
      loadSourceMapSync: () => ({ sources: ['src/original.ts'] }),
    })
  })

  it('should return stack frames without source maps', async function () {
    const callFrames = [
      {
        functionName: 'myFunction',
        location: {
          scriptId: 'script-1',
          lineNumber: 9, // 0-indexed
          columnNumber: 4, // 0-indexed
        },
      },
      {
        functionName: 'callerFunction',
        location: {
          scriptId: 'script-1',
          lineNumber: 19,
          columnNumber: 14,
        },
      },
    ]

    const result = await state.getStackFromCallFrames(callFrames)

    assert.strictEqual(result.length, 2)
    assert.deepStrictEqual(result[0], {
      fileName: '/app/plain.js',
      function: 'myFunction',
      lineNumber: 10, // 1-indexed
      columnNumber: 5, // 1-indexed
    })
    assert.deepStrictEqual(result[1], {
      fileName: '/app/plain.js',
      function: 'callerFunction',
      lineNumber: 20,
      columnNumber: 15,
    })
  })

  it('should apply source maps to stack frames', async function () {
    const callFrames = [
      {
        functionName: 'bundledFunction',
        location: {
          scriptId: 'script-2',
          lineNumber: 99, // 0-indexed generated position
          columnNumber: 24,
        },
      },
    ]

    const result = await state.getStackFromCallFrames(callFrames)

    assert.strictEqual(result.length, 1)
    assert.deepStrictEqual(result[0], {
      fileName: '/app/src/original.ts', // Mapped to original source
      function: 'bundledFunction',
      lineNumber: 42, // Original line from source map
      columnNumber: 10, // Original column from source map
    })
  })

  it('should handle mixed stack with and without source maps', async function () {
    const callFrames = [
      {
        functionName: 'bundledFunction',
        location: {
          scriptId: 'script-2',
          lineNumber: 99,
          columnNumber: 24,
        },
      },
      {
        functionName: 'plainFunction',
        location: {
          scriptId: 'script-1',
          lineNumber: 9,
          columnNumber: 4,
        },
      },
    ]

    const result = await state.getStackFromCallFrames(callFrames)

    assert.strictEqual(result.length, 2)
    // First frame: source-mapped
    assert.deepStrictEqual(result[0], {
      fileName: '/app/src/original.ts',
      function: 'bundledFunction',
      lineNumber: 42,
      columnNumber: 10,
    })
    // Second frame: no source map
    assert.deepStrictEqual(result[1], {
      fileName: '/app/plain.js',
      function: 'plainFunction',
      lineNumber: 10,
      columnNumber: 5,
    })
  })

  it('should decode percent-encoded file names', async function () {
    /** @type {Record<string, string>} */
    const originalSources = {
      'encoded.js.map': 'src/%5Bid%5D/original.ts',
      'query.js.map': 'src/task.ts?variant=%61',
      'literal.js.map': 'src/100%.ts',
      'backslashes.js.map': '..\\src\\index.ts',
    }
    const stateWithEncoding = createState({
      scripts: [
        { scriptId: 'plain', url: 'file:///app%20dir/plain.js' },
        { scriptId: 'query', url: 'file:///app%20dir/query.mjs?variant=%61' },
        { scriptId: 'encoded', url: 'file:///app%20dir/encoded.js', sourceMapURL: 'encoded.js.map' },
        { scriptId: 'sourceQuery', url: 'file:///app%20dir/query.js', sourceMapURL: 'query.js.map' },
        { scriptId: 'literal', url: 'file:///app%20dir/literal.js', sourceMapURL: 'literal.js.map' },
        { scriptId: 'backslashes', url: 'file:///app%20dir/dist/backslashes.js', sourceMapURL: 'backslashes.js.map' },
      ],
      getOriginalPosition: async (url, line, column, sourceMapURL) => ({
        source: originalSources[sourceMapURL],
        line: 42,
        column: 10,
        name: null,
      }),
    })

    const scriptIds = ['plain', 'query', 'encoded', 'sourceQuery', 'literal', 'backslashes']
    const result = await stateWithEncoding.getStackFromCallFrames(scriptIds.map(
      (scriptId) => ({ functionName: 'fn', location: { scriptId, lineNumber: 0, columnNumber: 0 } })
    ))

    assert.deepStrictEqual(result.map(({ fileName }) => fileName), [
      '/app dir/plain.js',
      '/app dir/query.mjs?variant=%61',
      '/app dir/src/[id]/original.ts',
      '/app dir/src/task.ts?variant=%61',
      '/app dir/src/100%.ts',
      '/app dir/src/index.ts',
    ])
  })

  it('should gracefully handle source map errors', async function () {
    // Create a state instance where getOriginalPosition throws
    const stateWithError = createState({
      scripts: [
        {
          scriptId: 'script-error',
          url: 'file:///app/error.js',
          sourceMapURL: 'error.js.map',
        },
      ],
      getOriginalPosition: async () => {
        throw new Error('Source map error')
      },
    })

    const callFrames = [
      {
        functionName: 'errorFunction',
        location: {
          scriptId: 'script-error',
          lineNumber: 5,
          columnNumber: 10,
        },
      },
    ]

    const result = await stateWithError.getStackFromCallFrames(callFrames)

    // Should fall back to generated positions when source map fails
    assert.strictEqual(result.length, 1)
    assert.deepStrictEqual(result[0], {
      fileName: '/app/error.js',
      function: 'errorFunction',
      lineNumber: 6, // 1-indexed generated position (fallback)
      columnNumber: 11,
    })
  })
})
