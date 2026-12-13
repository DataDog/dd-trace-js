#!/usr/bin/env node

'use strict'

const fs = require('node:fs')

const { describe, it } = require('mocha')
const semver = require('semver')

const useBundlerFixture = require('../helpers/bundler-fixture')

// Test with two webpack 5 versions: an older one and the latest
// Note: webpack 5.0.0 hardcodes "md4" in FileSystemInfo, incompatible with
// OpenSSL 3 (Node 18+). 5.54.0 is the first version where FileSystemInfo
// reads output.hashFunction, allowing sha256 to be used instead.
const webpackVersions = ['5.54.0', '5']
const timeout = 1000 * 60

webpackVersions.forEach((version) => {
  describe(`webpack ${version}`, function () {
    this.timeout(timeout)

    const { resolve, execSync } = useBundlerFixture(__dirname, `webpack@${version}`, timeout)

    it('works', () => {
      execSync('npm run build', { timeout })

      try {
        execSync('npm run built', { timeout })
      } finally {
        fs.rmSync(resolve('out.js'), { force: true })
      }
    })

    it('does not bundle modules listed in externals', () => {
      execSync('node ./build-and-test-skip-external.js', { timeout })
    })

    it('injects Git metadata into bundled applications', () => {
      execSync('node ./build-and-test-git-tags.js', { timeout })
    })

    it('prints error when user enables optimization.minimize', () => {
      execSync('node ./build-and-test-minify.js', { timeout })
    })

    it('instruments orchestrion-based integrations', function () {
      // The @langchain/langgraph fixture depends on @langchain/core, which relies on the global `crypto`.
      const { engines } = require(resolve('node_modules/@langchain/core/package.json'))
      if (!semver.satisfies(process.versions.node, engines.node)) this.skip()

      execSync('node ./build-and-test-orchestrion.js', { timeout })
    })
  })
})
