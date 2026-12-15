'use strict'

const assert = require('node:assert/strict')
const { cp, readFile, rename, writeFile } = require('node:fs/promises')
const { join } = require('node:path')

const { sandboxCwd } = require('../helpers')
const { setup } = require('./utils')

describe('Dynamic Instrumentation', function () {
  describe('source map support', function () {
    describe('Different file extension (TypeScript)', function () {
      const t = setup({
        testApp: 'target-app/source-map-support/typescript.js',
        testAppSource: 'target-app/source-map-support/typescript.ts',
      })

      beforeEach(() => { t.triggerBreakpoint() })

      it('should support source maps', function (done) {
        t.agent.on('debugger-input', ({ payload: [{ debugger: { snapshot: { probe: { location }, stack } } }] }) => {
          assert.deepStrictEqual(location, {
            file: 'target-app/source-map-support/typescript.ts',
            lines: ['11'],
          })

          // Verify stack trace also uses original source locations
          assert.ok(Array.isArray(stack), 'stack should be an array')
          assert.ok(stack.length > 0, 'stack should have at least one frame')
          const topFrame = stack[0]
          assert.match(topFrame.fileName, /typescript\.ts$/, 'Top frame should reference original TypeScript file')
          assert.strictEqual(topFrame.lineNumber, 11, 'Top frame should have original line number')

          done()
        })

        t.agent.addRemoteConfig(t.rcConfig)
      })
    })

    describe('Column information required (Minified)', function () {
      const t = setup({
        testApp: 'target-app/source-map-support/minify.min.js',
        testAppSource: 'target-app/source-map-support/minify.js',
      })

      beforeEach(() => { t.triggerBreakpoint() })

      it('should support source maps', function (done) {
        t.agent.on('debugger-input', ({ payload: [{ debugger: { snapshot: { probe: { location }, stack } } }] }) => {
          assert.deepStrictEqual(location, {
            file: 'target-app/source-map-support/minify.js',
            lines: ['9'],
          })

          // Verify stack trace also uses original source locations
          assert.ok(Array.isArray(stack), 'stack should be an array')
          assert.ok(stack.length > 0, 'stack should have at least one frame')
          const topFrame = stack[0]
          assert.match(topFrame.fileName, /minify\.js$/, 'Top frame should reference original minified source file')
          assert.strictEqual(topFrame.lineNumber, 9, 'Top frame should have original line number')

          done()
        })

        t.agent.addRemoteConfig(t.rcConfig)
      })
    })

    describe('Literal percent escape in a map filename under a directory with a space', function () {
      const t = setup({
        // The probe targets the source file by its path in the repository, which only shares a suffix with the
        // deployed path
        testApp: 'target-app/with space/source-map-support/typescript.js',
        testAppSource: 'target-app/source-map-support/typescript.ts',
      })

      before(async function () {
        // Create the directory in the sandbox only, as a space in a committed path is a hazard for tooling
        const targetApp = join(sandboxCwd(), 'debugger', 'target-app')
        const deployed = join(targetApp, 'with space', 'source-map-support')
        await cp(join(targetApp, 'source-map-support'), deployed, { recursive: true })
        await rename(join(deployed, 'typescript.js.map'), join(deployed, 'typescript%20v1.js.map'))
        const scriptPath = join(deployed, 'typescript.js')
        const script = await readFile(scriptPath, 'utf8')
        await writeFile(scriptPath, script.replace('sourceMappingURL=typescript.js.map',
          'sourceMappingURL=typescript%20v1.js.map'))
      })

      beforeEach(() => { t.triggerBreakpoint() })

      it('should support source maps', function (done) {
        t.agent.on('debugger-input', ({ payload: [{ debugger: { snapshot: { probe: { location }, stack } } }] }) => {
          assert.deepStrictEqual(location, {
            file: 'target-app/source-map-support/typescript.ts',
            lines: ['11'],
          })

          const topFrame = stack[0]
          assert.match(topFrame.fileName, /typescript\.ts$/, 'Top frame should reference original TypeScript file')
          assert.strictEqual(topFrame.lineNumber, 11, 'Top frame should have original line number')

          done()
        })

        t.agent.addRemoteConfig(t.rcConfig)
      })
    })

    describe('Percent-encoded source paths', function () {
      const t = setup({
        testApp: 'target-app/build/source-map-support/typescript.js',
        testAppSource: 'target-app/source-map-support/typescript.ts',
      })
      const sourceFile = 'target-app/(group)/[id].ts'

      before(async function () {
        // Encode the source path the way Turbopack does for Next.js route groups and dynamic segments
        const targetApp = join(sandboxCwd(), 'debugger', 'target-app')
        const deployed = join(targetApp, 'build', 'source-map-support')
        await cp(join(targetApp, 'source-map-support'), deployed, { recursive: true })
        const sourceMapPath = join(deployed, 'typescript.js.map')
        const sourceMap = JSON.parse(await readFile(sourceMapPath, 'utf8'))
        sourceMap.sources = ['../../%28group%29/%5Bid%5D.ts']
        await writeFile(sourceMapPath, JSON.stringify(sourceMap))
      })

      beforeEach(() => { t.triggerBreakpoint() })

      it('should support source maps', function (done) {
        const lines = [String(t.breakpoint.line)]

        t.agent.on('debugger-input', ({ payload: [{ debugger: { snapshot: { probe: { location }, stack } } }] }) => {
          assert.deepStrictEqual(location, { file: sourceFile, lines })

          const topFrame = stack[0]
          assert.match(topFrame.fileName, /\/target-app\/\(group\)\/\[id\]\.ts$/)
          assert.strictEqual(topFrame.lineNumber, t.breakpoint.line)

          done()
        })

        t.agent.addRemoteConfig(t.generateRemoteConfig({ where: { sourceFile, lines } }))
      })
    })

    describe('Index source map', function () {
      const t = setup({
        testApp: 'target-app/index-maps/source-map-support/typescript.js',
        testAppSource: 'target-app/source-map-support/typescript.ts',
      })

      before(async function () {
        // Turbopack writes index maps, which list their sources only in the regular maps of their sections
        const targetApp = join(sandboxCwd(), 'debugger', 'target-app')
        const deployed = join(targetApp, 'index-maps', 'source-map-support')
        await cp(join(targetApp, 'source-map-support'), deployed, { recursive: true })
        const sourceMapPath = join(deployed, 'typescript.js.map')
        const sourceMap = JSON.parse(await readFile(sourceMapPath, 'utf8'))
        await writeFile(sourceMapPath, JSON.stringify({
          version: 3,
          sections: [{ offset: { line: 0, column: 0 }, map: sourceMap }],
        }))
      })

      beforeEach(() => { t.triggerBreakpoint() })

      it('should support source maps', function (done) {
        t.agent.on('debugger-input', ({ payload: [{ debugger: { snapshot: { probe: { location }, stack } } }] }) => {
          assert.deepStrictEqual(location, {
            file: 'target-app/source-map-support/typescript.ts',
            lines: [String(t.breakpoint.line)],
          })

          const topFrame = stack[0]
          assert.match(topFrame.fileName, /\/target-app\/index-maps\/source-map-support\/typescript\.ts$/)
          assert.strictEqual(topFrame.lineNumber, t.breakpoint.line)

          done()
        })

        t.agent.addRemoteConfig(t.rcConfig)
      })
    })

    // The source map for the bundled application contains a relative path in its `sources` array, which will fail this
    // test if not properly handled
    describe('Relative source paths', function () {
      const t = setup({
        testApp: 'target-app/source-map-support/bundle.js',
        testAppSource: 'target-app/source-map-support/hello/world.ts',
        dependencies: [],
      })

      beforeEach(() => { t.triggerBreakpoint() })

      it('should support relative source paths in source maps', function (done) {
        t.agent.on('debugger-input', ({ payload: [{ debugger: { snapshot: { probe: { location }, stack } } }] }) => {
          assert.deepStrictEqual(location, {
            file: 'target-app/source-map-support/hello/world.ts',
            lines: ['2'],
          })

          // Verify stack trace also uses original source locations with relative paths
          assert.ok(Array.isArray(stack), 'stack should be an array')
          assert.ok(stack.length > 0, 'stack should have at least one frame')
          const topFrame = stack[0]
          assert.match(topFrame.fileName, /hello\/world\.ts$/, 'Top frame should reference original TypeScript file')
          assert.strictEqual(topFrame.lineNumber, 2, 'Top frame should have original line number')

          done()
        })

        t.agent.addRemoteConfig(t.rcConfig)
      })
    })
  })
})
