'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { describe, it, beforeEach, afterEach } = require('mocha')
const proxyquire = require('proxyquire').noPreserveCache()

const CACHE_MODULE_PATH = path.resolve(__dirname, '../../src/ci-visibility/test-optimization-cache.js')

describe('test-optimization-cache', () => {
  const originalCacheEnv = process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE
  let tempDir

  beforeEach(() => {
    delete process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-test-opt-cache-spec-'))
  })

  afterEach(() => {
    if (originalCacheEnv === undefined) {
      delete process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE
    } else {
      process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE = originalCacheEnv
    }
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  it('writes settings atomically via a temporary sibling file and leaves no .tmp files behind', () => {
    const cachePath = path.join(tempDir, 'settings-cache.json')
    process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE = cachePath

    const cache = proxyquire('../../src/ci-visibility/test-optimization-cache', {})
    cache.writeSettingsToCache({ itrEnabled: true })
    cache.writeCoverageBackfillToCache({ 'a.js': [1] }, '/repo')

    assert.deepStrictEqual(JSON.parse(fs.readFileSync(cachePath, 'utf8')), {
      itrEnabled: true,
      _ddCoverageBackfill: { 'a.js': [1] },
      _ddCoverageBackfillRootDir: '/repo',
    })
    assert.deepStrictEqual(fs.readdirSync(tempDir), ['settings-cache.json'])
  })

  it('cleans up temporary file if atomic rename fails', () => {
    const cachePath = path.join(tempDir, 'settings-cache.json')
    process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE = cachePath

    const cache = proxyquire('../../src/ci-visibility/test-optimization-cache', {
      'node:fs': {
        ...fs,
        renameSync: () => {
          throw new Error('EACCES')
        },
      },
    })

    cache.writeSettingsToCache({ itrEnabled: true })

    assert.deepStrictEqual(fs.readdirSync(tempDir), [])
  })

  it('swallows cleanup errors when both rename and temporary-file removal fail', () => {
    const cachePath = path.join(tempDir, 'settings-cache.json')
    process.env.DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE = cachePath

    const cache = proxyquire('../../src/ci-visibility/test-optimization-cache', {
      'node:fs': {
        ...fs,
        renameSync: () => {
          throw new Error('EACCES')
        },
        rmSync: () => {
          throw new Error('EBUSY')
        },
      },
    })

    cache.writeSettingsToCache({ itrEnabled: true })
    assert.strictEqual(fs.existsSync(cachePath), false)
  })

  it('swallows cleanup errors during process exit for auto-generated cache files', () => {
    const exitListeners = []
    const originalOnce = process.once
    process.once = (event, listener) => {
      if (event === 'exit') {
        exitListeners.push(listener)
        return process
      }
      return originalOnce.call(process, event, listener)
    }

    try {
      const cache = proxyquire('../../src/ci-visibility/test-optimization-cache', {
        'node:fs': {
          ...fs,
          rmSync: () => {
            throw new Error('EPERM')
          },
        },
      })
      const generatedPath = cache.setupSettingsCachePath()
      assert.match(generatedPath, /\.json$/)
      assert.strictEqual(exitListeners.length, 1)
      exitListeners[0]()
    } finally {
      process.once = originalOnce
    }
  })

  it('removes auto-generated temp settings cache file on process exit', () => {
    const cachePath = execFileSync(
      process.execPath,
      [
        '-e',
        `const c = require(${JSON.stringify(CACHE_MODULE_PATH)});` +
        'const p = c.setupSettingsCachePath();' +
        'c.writeSettingsToCache({ ok: true });' +
        'process.stdout.write(p);',
      ],
      {
        env: { ...process.env, DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE: '' },
        encoding: 'utf8',
      }
    )

    assert.ok(cachePath.length > 0)
    assert.strictEqual(fs.existsSync(cachePath), false)
  })

  it('does not delete a user-provided settings cache path on process exit', () => {
    const cachePath = path.join(tempDir, 'user-provided.json')

    execFileSync(
      process.execPath,
      [
        '-e',
        `const c = require(${JSON.stringify(CACHE_MODULE_PATH)});` +
        'c.setupSettingsCachePath();' +
        'c.writeSettingsToCache({ ok: true });',
      ],
      {
        env: { ...process.env, DD_EXPERIMENTAL_TEST_OPT_SETTINGS_CACHE: cachePath },
        encoding: 'utf8',
      }
    )

    assert.strictEqual(fs.existsSync(cachePath), true)
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(cachePath, 'utf8')), { ok: true })
  })
})
