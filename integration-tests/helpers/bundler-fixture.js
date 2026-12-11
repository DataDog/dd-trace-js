'use strict'

const childProcess = require('node:child_process')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { basename, join } = require('node:path')

const { after, before } = require('mocha')

const { BUN, BUN_CONFIG, withBun } = require('./bun')

const checkout = join(__dirname, '../..')
const checkoutLinks = [
  '.git',
  'esbuild.js',
  'index.js',
  'init.js',
  'node_modules',
  'package.json',
  'packages',
  'version.js',
  'webpack.js',
]
const localInstallFiles = new Set(['node_modules', 'bun.lock', 'bun.lockb', 'package-lock.json', 'yarn.lock'])

/**
 * @param {string} sourceDirectory
 * @param {string} bundler
 * @param {number} timeout
 */
function useBundlerFixture (sourceDirectory, bundler, timeout) {
  let temporaryRoot
  let directory

  before(() => {
    // Bun pack walks the checkout while other suites install their fixtures.
    temporaryRoot = fs.mkdtempSync(join(tmpdir(), 'dd-trace-bundler-'))
    // Mocha's allowUncaught can exit before it runs teardown.
    process.once('uncaughtExceptionMonitor', cleanup)
    for (const link of checkoutLinks) {
      const target = join(checkout, link)
      const type = fs.statSync(target).isDirectory() ? 'junction' : 'file'
      fs.symlinkSync(target, join(temporaryRoot, link), type)
    }

    directory = join(temporaryRoot, 'integration-tests', basename(sourceDirectory))
    fs.cpSync(sourceDirectory, directory, {
      recursive: true,
      filter: source => !localInstallFiles.has(basename(source)),
    })
    childProcess.execFileSync(BUN, ['add', bundler, `--config=${BUN_CONFIG}`, '--linker=hoisted', '--no-save'], {
      cwd: directory,
      env: withBun(),
      timeout,
    })
  })

  after(cleanup)

  function cleanup () {
    process.removeListener('uncaughtExceptionMonitor', cleanup)
    if (temporaryRoot) fs.rmSync(temporaryRoot, { recursive: true, force: true })
  }

  /**
   * @param {string[]} parts
   */
  function resolve (...parts) {
    return join(directory, ...parts)
  }

  /**
   * @param {string} command
   * @param {import('node:child_process').ExecSyncOptions} [options]
   */
  function execSync (command, options) {
    // eslint-disable-next-line no-console
    console.log(command)
    childProcess.execSync(command, { env: withBun(), ...options, cwd: directory })
  }

  return { resolve, execSync }
}

module.exports = useBundlerFixture
