'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { sandboxCwd, useSandbox } = require('./helpers')

describe('sandbox fixture copies', () => {
  const directory = path.join(os.tmpdir(), `dd-trace-sandbox-${randomUUID()}`)
  const first = path.join(directory, 'first')
  const second = path.join(directory, 'second')

  before(() => {
    for (const source of [first, second]) {
      fs.mkdirSync(path.join(source, 'nested'), { recursive: true })
      fs.writeFileSync(path.join(source, 'shared.txt'), source)
      fs.writeFileSync(path.join(source, 'nested', 'shared.txt'), source)
    }
    fs.writeFileSync(path.join(first, 'first-only.txt'), first)
    fs.writeFileSync(path.join(second, 'second-only.txt'), second)
    for (let i = 0; i < 200; i++) {
      fs.writeFileSync(path.join(first, `${String(i).padStart(3, '0')}.txt`), first)
    }
  })

  after(() => fs.rmSync(directory, { recursive: true, force: true }))

  for (const scenario of [
    { name: 'empty sources', sources: [], expected: {}, absent: ['shared.txt'] },
    {
      name: 'one source',
      sources: [path.join(first, '*')],
      expected: { 'shared.txt': first, 'nested/shared.txt': first, 'first-only.txt': first },
      absent: ['second-only.txt'],
    },
    {
      name: 'disjoint sources',
      sources: [path.join(first, 'first-only.txt'), path.join(second, 'second-only.txt')],
      expected: { 'first-only.txt': first, 'second-only.txt': second },
      absent: ['shared.txt'],
    },
    {
      name: 'overlapping sources',
      sources: [path.join(first, '*'), path.join(second, '*')],
      expected: {
        'shared.txt': second,
        'nested/shared.txt': second,
        'first-only.txt': first,
        'second-only.txt': second,
      },
      absent: [],
    },
  ]) {
    describe(scenario.name, () => {
      useSandbox([], false, scenario.sources)

      it('applies sources in order', () => {
        const folder = sandboxCwd()
        for (const filename of scenario.absent) {
          assert.strictEqual(fs.existsSync(path.join(folder, filename)), false)
        }
        for (const [filename, contents] of Object.entries(scenario.expected)) {
          assert.strictEqual(fs.readFileSync(path.join(folder, filename), 'utf8'), contents)
        }
        assert.strictEqual(fs.existsSync(path.join(folder, 'node_modules', 'dd-trace', 'package.json')), true)
      })
    })
  }

  describe('failed source', () => {
    it('rejects without copying later sources', () => {
      const temporary = path.join(directory, 'failed')
      fs.mkdirSync(temporary)
      const spec = path.join(directory, 'failed.spec.cjs')
      fs.writeFileSync(spec, `
'use strict'
const { useSandbox } = require(${JSON.stringify(path.join(__dirname, 'helpers'))})
describe('failed source', () => {
  useSandbox([], false, ${JSON.stringify([path.join(directory, 'missing-fixtures'), path.join(second, '*')])})
  it('does not run', () => {})
})
`)
      const result = spawnSync(process.execPath, [
        require.resolve('mocha/bin/mocha.js'), '--no-config', '--no-package', '--reporter', 'json', spec,
      ], {
        cwd: path.join(__dirname, '..'),
        encoding: 'utf8',
        env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
      })
      assert.strictEqual(result.status, 1)
      assert.match(result.stdout, /missing-fixtures/)

      const roots = fs.readdirSync(temporary, { withFileTypes: true }).filter(entry => entry.isDirectory())
      assert.strictEqual(roots.length, 1)
      const root = path.join(temporary, roots[0].name)
      const folders = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory())
      assert.strictEqual(folders.length, 1)
      assert.strictEqual(fs.existsSync(path.join(root, folders[0].name, 'second-only.txt')), false)
    })
  })
})

describe('sandbox package installs', () => {
  const directory = path.join(os.tmpdir(), `dd-trace-sandbox-install-${randomUUID()}`)
  const spec = path.join(directory, 'install.spec.cjs')
  const tarball = path.join(directory, 'dd-trace.tgz')

  before(() => {
    fs.mkdirSync(directory)
    fs.writeFileSync(tarball, '')
    fs.writeFileSync(spec, `
'use strict'
const childProcess = require('node:child_process')
childProcess.execSync = (command, options) => {
  if (command.includes(' add ')) {
    const phase = command.includes(' add file:') ? 'dd-trace tarball' : 'fixture dependencies'
    console.log('sandbox-install', phase, options.env.BUN_CONFIG_HTTP_IDLE_TIMEOUT)
    if (phase === process.env.FAIL_SANDBOX_INSTALL) {
      throw new Error('Bun install failed')
    }
  }
}
const { useSandbox } = require(${JSON.stringify(path.join(__dirname, 'helpers'))})
useSandbox(['fixture@1.0.0'], false, [])
it('sets up the sandbox', () => {})
`)
  })

  after(() => fs.rmSync(directory, { recursive: true, force: true }))

  for (const { name, ci, idleTimeout, expected, failure } of [
    { name: 'sets the default HTTP idle timeout in CI', ci: 'true', expected: '15' },
    { name: 'honors an explicit HTTP idle timeout', ci: 'true', idleTimeout: '0', expected: '0' },
    { name: 'uses the Bun default for local runs', ci: 'false' },
    { name: 'reports fixture dependency failures', ci: 'true', expected: '15', failure: 'fixture dependencies' },
    { name: 'reports tracer tarball failures', ci: 'true', expected: '15', failure: 'dd-trace tarball' },
  ]) {
    it(name, () => {
      const { status, stdout, stderr } = spawnSync(process.execPath, [
        require.resolve('mocha/bin/mocha.js'), '--no-config', '--no-package', spec,
      ], {
        cwd: path.join(__dirname, '..'),
        encoding: 'utf8',
        env: {
          ...process.env,
          CI: ci,
          BUN_CONFIG_HTTP_IDLE_TIMEOUT: idleTimeout,
          DD_TEST_SANDBOX_TARBALL_PATH: tarball,
          FAIL_SANDBOX_INSTALL: failure,
          MOCHA_OPTIONS: undefined,
          TESTING_NO_INTEGRATION_SANDBOX: '0',
          TMPDIR: directory,
          TMP: directory,
          TEMP: directory,
        },
      })
      assert.strictEqual(status, failure ? 1 : 0, stdout + stderr)
      if (failure) {
        assert.match(stderr, new RegExp(`Bun failed to install ${failure} after \\d+ ms`))
        assert.match(stdout, /Error: Bun install failed/)
      }

      const phases = failure === 'fixture dependencies' ? [failure] : ['fixture dependencies', 'dd-trace tarball']
      const installs = phases.map(phase => `sandbox-install ${phase} ${expected}`)
      assert.deepStrictEqual(stdout.match(/^sandbox-install .+$/gm), installs)
    })
  }
})
