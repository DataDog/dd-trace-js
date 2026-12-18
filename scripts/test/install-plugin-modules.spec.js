'use strict'

// `versions/bunfig.toml` pins the hoisted linker. Wrappers reject npm and yarn installs
// while preserving the native build tools on PATH.

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const path = require('node:path')

// eslint-disable-next-line n/no-restricted-require
const semver = require('semver')

const repoRoot = path.resolve(__dirname, '..', '..')
const installScript = path.join(repoRoot, 'scripts', 'install_plugin_modules.js')
const versionsDir = path.join(repoRoot, 'versions')
// Resolve the runtime location of bun. CI installs bun two different ways (the official
// `~/.bun/bin/bun` install script on dev machines and `npm install -g bun@<ver>` in the
// `actions/node` composite, which lands it under `npm prefix -g`), so a hard-coded path
// would silently fail on whichever environment doesn't match. Honour `BUN_BIN` for
// explicit overrides, fall back to a `which bun` lookup against the current PATH.
const bunBinary = resolveBunBinary()
let wrapperDirectory

describe('scripts/install_plugin_modules.js', function () {
  this.timeout(180_000)

  before(() => {
    wrapperDirectory = createPackageManagerWrappers()
    if (!fs.existsSync(versionsDir)) return
    for (const entry of fs.readdirSync(versionsDir)) {
      if (entry === 'bunfig.toml') continue
      fs.rmSync(path.join(versionsDir, entry), { recursive: true, force: true })
    }
  })

  after(() => {
    fs.rmSync(wrapperDirectory, { recursive: true, force: true })
  })

  it('installs every pino sandbox to a version satisfying its declared range, using bun (not yarn)', () => {
    const traceFile = path.join(wrapperDirectory, 'trace.ndjson')
    runInstall('pino', wrapperDirectory, traceFile)

    const sandboxFolders = fs.readdirSync(versionsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('pino@'))
      .map(entry => entry.name)
      .sort()

    assert.ok(
      sandboxFolders.length >= 4,
      `expected at least four pino@<ver> sandboxes (two ranges × {coerced, raw}), got: ${sandboxFolders.join(', ')}`
    )

    const resolvedVersions = {}
    const expectedVersions = {}
    for (const folder of sandboxFolders) {
      // Resolve from inside the sandbox so the assertion follows the same lookup path as the plugin tests.
      const sandboxIndex = path.join(versionsDir, folder, 'index.js')
      const sandboxRequire = createRequire(sandboxIndex)
      const resolved = JSON.parse(fs.readFileSync(sandboxRequire.resolve('pino/package.json'), 'utf8')).version
      const declaredRange = folder.slice('pino@'.length)
      resolvedVersions[folder] = resolved
      expectedVersions[folder] = semver.satisfies(resolved, declaredRange)
        ? resolved
        : `range '${declaredRange}' violated by '${resolved}'`
    }

    assert.deepStrictEqual(resolvedVersions, expectedVersions)
    assert.strictEqual(resolvedVersions['pino@4'], '4.17.6')
    assert.strictEqual(resolvedVersions['pino@5'], '5.17.0')
    assert.strictEqual(resolvedVersions['pino@>=5 <6.8.0'], '6.7.0')
    assert.deepStrictEqual(readVersionsManifest().trustedDependencies, ['pino', 'pino-pretty'])

    const lockPath = path.join(versionsDir, 'bun.lock')
    const firstLock = fs.readFileSync(lockPath, 'utf8')
    runInstall('pino')
    assert.strictEqual(fs.readFileSync(lockPath, 'utf8'), firstLock)

    const packageManagerCalls = fs.readFileSync(traceFile, 'utf8')
      .trim()
      .split('\n')
      .map(JSON.parse)
    assert.deepStrictEqual(packageManagerCalls, [
      ['bun', 'install', '--trust'],
      ['bun', 'update', '--recursive', '--trust'],
      ['bun', 'install', '--trust'],
      ['bun', 'update', '--recursive', '--trust'],
    ])
  })

  it('isolates manifests rewritten by Aerospike preinstalls', function () {
    if (process.arch === 'arm64') {
      // Aerospike fixture generation is disabled on ARM64.
      this.skip()
    }

    const archives = {}
    for (const version of ['4.0.0', '5.1.1']) {
      const fixture = path.join(wrapperDirectory, 'aerospike', version, 'package')
      fs.mkdirSync(fixture, { recursive: true })
      fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({
        name: 'aerospike',
        version,
        scripts: { preinstall: 'node install.js' },
      }) + '\n')
      fs.writeFileSync(path.join(fixture, 'install.js'), String.raw`
const fs = require('node:fs')
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'))
manifest.preinstalled = true
fs.writeFileSync('package.json', JSON.stringify(manifest) + '\n')
`)
      archives[version] = path.join(wrapperDirectory, `aerospike-${version}.tgz`)
      const packed = spawnSync('tar', ['-czf', archives[version], '-C', path.dirname(fixture), 'package'], {
        encoding: 'utf8',
      })
      assert.strictEqual(packed.status, 0, packed.stderr)
    }

    const preload = path.join(wrapperDirectory, 'aerospike-override.js')
    fs.writeFileSync(preload, `
const fs = require('node:fs/promises')
const path = require('node:path')
const writeFile = fs.writeFile
fs.writeFile = (file, data, ...options) => {
  if (String(file).endsWith('package.json')) {
    const manifest = JSON.parse(data)
    if (manifest.dependencies?.aerospike) {
      const version = path.basename(path.dirname(file)).startsWith('aerospike@4') ? '4.0.0' : '5.1.1'
      manifest.dependencies.aerospike = 'file:' + ${JSON.stringify(archives)}[version]
      data = JSON.stringify(manifest)
    }
  }
  return writeFile(file, data, ...options)
}
`)

    const cache = path.join(versionsDir, '.aerospike-cache')
    try {
      runInstall('aerospike', undefined, undefined, {
        NODE_OPTIONS: `--require=${preload}`,
        PACKAGE_VERSION_RANGE: '>=4.0.0 <5.2.0',
        BUN_INSTALL_CACHE_DIR: cache,
      })

      const first = path.join(versionsDir, 'aerospike@4.0.0/node_modules/aerospike/package.json')
      const second = path.join(versionsDir, 'aerospike@4/node_modules/aerospike/package.json')
      assert.notStrictEqual(fs.realpathSync(first), fs.realpathSync(second))
      const original = fs.readFileSync(second, 'utf8')
      assert.strictEqual(JSON.parse(original).preinstalled, true)

      fs.writeFileSync(first, JSON.stringify({ name: 'aerospike', version: '4.0.0', rewritten: true }) + '\n')

      assert.strictEqual(fs.readFileSync(second, 'utf8'), original)
    } finally {
      fs.rmSync(cache, { recursive: true, force: true })
    }
  })

  it('installs the latest GraphQL executor in each major despite older transitive dependencies', () => {
    runInstall('graphql')

    const expectedVersions = {
      '0.0.14': '0.0.14',
      0: '0.0.20',
      1: '1.5.7',
      2: '2.1.0',
      3: '3.0.0',
      4: require('../../packages/dd-trace/test/plugins/versions/package.json').dependencies['@graphql-tools/executor'],
    }
    for (const [version, expected] of Object.entries(expectedVersions)) {
      const executor = require(path.join(versionsDir, `@graphql-tools/executor@${version}`))
      assert.strictEqual(executor.version(), expected, version)
      executor.get()
    }

    const lock = fs.readFileSync(path.join(versionsDir, 'bun.lock'), 'utf8')
    runInstall('graphql')
    assert.strictEqual(fs.readFileSync(path.join(versionsDir, 'bun.lock'), 'utf8'), lock)
  })

  it('reports guidance when Bun cannot install the generated workspaces', () => {
    const result = spawnInstall('express', {
      DD_TEST_FAIL_BUN_INSTALL: 'true',
    })

    assert.strictEqual(result.status, 1)
    assert.match(result.stderr, /If a plugin declares a version range that spans a major version that was never/)
    assert.match(result.stderr, /Original error:/)
  })

  it('does not retry a failed install against partial state', () => {
    const traceFile = path.join(wrapperDirectory, 'failed-install-trace.ndjson')
    const failureMarker = path.join(wrapperDirectory, 'failed-install')
    const result = spawnInstall('not-a-plugin', {
      DD_TEST_FAIL_BUN_INSTALL_ONCE_FILE: failureMarker,
      DD_TEST_PACKAGE_MANAGER_TRACE_FILE: traceFile,
    })

    assert.strictEqual(result.status, 1)
    assert.deepStrictEqual(
      fs.readFileSync(traceFile, 'utf8').trim().split('\n').map(JSON.parse),
      [['bun', 'install', '--trust']]
    )
  })

  it('does not record a successful rebuild when updating workspace ceilings fails', () => {
    const nodeAbiFile = path.join(versionsDir, '.node-abi')
    const traceFile = path.join(wrapperDirectory, 'failed-update-trace.ndjson')
    fs.writeFileSync(nodeAbiFile, 'stale')
    const result = spawnInstall('q', {
      DD_TEST_FAIL_BUN_UPDATE: 'true',
      DD_TEST_PACKAGE_MANAGER_TRACE_FILE: traceFile,
    })

    assert.strictEqual(result.status, 1)
    assert.strictEqual(fs.readFileSync(nodeAbiFile, 'utf8'), 'stale')
    assert.deepStrictEqual(
      fs.readFileSync(traceFile, 'utf8').trim().split('\n').map(JSON.parse),
      [['bun', 'install', '--trust', '--force'], ['bun', 'update', '--recursive', '--trust']]
    )
  })

  it('rebuilds dependencies after failed postinstalls and Node ABI changes', () => {
    const fixture = path.join(wrapperDirectory, 'native', 'package')
    fs.mkdirSync(fixture, { recursive: true })
    fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({
      name: 'q',
      version: '1.5.1',
      main: 'index.js',
      scripts: { postinstall: 'node install.js' },
    }))
    fs.writeFileSync(path.join(fixture, 'index.js'),
      "module.exports = require('node:fs').readFileSync(require('node:path').join(__dirname, 'built'), 'utf8')\n")
    fs.writeFileSync(path.join(fixture, 'install.js'),
      "if (process.env.DD_TEST_FAIL_NATIVE_INSTALL === 'true') process.exit(1)\n" +
      "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'built'), process.versions.modules)\n")
    const archive = path.join(wrapperDirectory, 'native.tgz')
    const packed = spawnSync('tar', ['-czf', archive, '-C', path.dirname(fixture), 'package'], { encoding: 'utf8' })
    assert.strictEqual(packed.status, 0, packed.stderr)

    const preload = path.join(wrapperDirectory, 'native-override.js')
    fs.writeFileSync(preload, `
const fs = require('node:fs/promises')
const writeFile = fs.writeFile
fs.writeFile = (file, data, ...options) => {
  if (String(file).endsWith('package.json')) {
    const manifest = JSON.parse(data)
    if (manifest.dependencies?.q) {
      manifest.dependencies.q = ${JSON.stringify(`file:${archive}`)}
      data = JSON.stringify(manifest)
    }
  }
  return writeFile(file, data, ...options)
}
`)
    const env = { NODE_OPTIONS: `--require=${preload}`, PACKAGE_VERSION_RANGE: '1.5.1' }
    const result = spawnInstall('q', { ...env, DD_TEST_FAIL_NATIVE_INSTALL: 'true' })
    assert.strictEqual(result.status, 1, result.stderr)
    assert.match(result.stderr, /install script from "q" exited with 1/)

    runInstall('q', undefined, undefined, env)

    const nodeAbiFile = path.join(versionsDir, '.node-abi')
    const lockFile = path.join(versionsDir, 'bun.lock')
    const lock = fs.readFileSync(lockFile, 'utf8')
    fs.writeFileSync(nodeAbiFile, 'stale')
    const failedRebuild = spawnInstall('q', { ...env, DD_TEST_FAIL_NATIVE_INSTALL: 'true' })
    assert.strictEqual(failedRebuild.status, 1, failedRebuild.stderr)
    assert.strictEqual(fs.readFileSync(nodeAbiFile, 'utf8'), 'stale')

    runInstall('q', undefined, undefined, env)
    assert.strictEqual(fs.readFileSync(nodeAbiFile, 'utf8'), process.versions.modules)
    assert.strictEqual(fs.readFileSync(lockFile, 'utf8'), lock)

    const rebuilt = spawnSync(process.execPath, ['-e', `
require('node:assert/strict').strictEqual(
  require(${JSON.stringify(path.join(versionsDir, 'q@1.5.1'))}).get(), process.versions.modules,
  'the next invocation must run the failed postinstall again'
)
`], { encoding: 'utf8' })
    assert.strictEqual(rebuilt.status, 0, rebuilt.stderr)
  })

  it('supports a plugin filter that generates no workspaces', () => {
    fs.rmSync(path.join(versionsDir, 'node_modules'), { recursive: true, force: true })
    fs.rmSync(path.join(versionsDir, 'bun.lock'), { force: true })

    runInstall('not-a-plugin')
  })

  it('rejects an open-ended external dependency without a canonical version cap', () => {
    const preload = path.join(wrapperDirectory, 'missing-external-cap.js')
    fs.writeFileSync(preload, `
const latests = require(${JSON.stringify(path.join(repoRoot, 'packages/dd-trace/test/plugins/versions/package.json'))})
const externals = require(${JSON.stringify(path.join(repoRoot, 'packages/dd-trace/test/plugins/externals'))})
delete latests.dependencies.bluebird
externals.moleculer = [{ name: 'bluebird', versions: ['3.7.2'], version: '*', dep: true, forced: true }]
`)

    const result = spawnInstall('moleculer', { NODE_OPTIONS: `--require=${preload}` })

    assert.strictEqual(result.status, 1, result.stderr)
    assert.match(result.stderr, /Latest version for 'bluebird' needs to be defined/)
  })

  it('caps forced transitive dependencies at their canonical versions', () => {
    runInstall('google-cloud-vertexai')

    const manifest = require(path.join(versionsDir, '@google-cloud', 'vertexai', 'package.json'))
    assert.strictEqual(semver.subset(manifest.dependencies['google-auth-library'], '^9.0.0'), true)
    const latest = require('../../packages/dd-trace/test/plugins/versions/package.json')
      .dependencies['google-auth-library']
    assert.strictEqual(semver.subset(manifest.dependencies['google-auth-library'], `<=${latest}`), true)
    const vertexAI = require(path.join(versionsDir, '@google-cloud', 'vertexai'))
    const directAuthPath = fs.realpathSync(vertexAI.getPath('google-auth-library'))
    const vertexAuthPath = fs.realpathSync(createRequire(vertexAI.getPath()).resolve('google-auth-library'))
    assert.strictEqual(vertexAuthPath, directAuthPath)
  })

  it('prefers runtime peer ranges over development dependencies', () => {
    runInstall('graphql-jit')

    const sandboxRequire = createRequire(path.join(versionsDir, 'graphql-jit', 'index.js'))
    const dependency = JSON.parse(fs.readFileSync(sandboxRequire.resolve('graphql-jit/package.json'), 'utf8'))
    const graphql = JSON.parse(fs.readFileSync(sandboxRequire.resolve('graphql/package.json'), 'utf8'))

    assert.ok(semver.satisfies(graphql.version, dependency.peerDependencies.graphql))
    const latest = require('../../packages/dd-trace/test/plugins/versions/package.json').dependencies.graphql
    assert.ok(semver.lte(graphql.version, latest))
    assert.strictEqual(sandboxRequire('graphql').parse('{ field }').definitions[0].operation, 'query')
  })

  it('pins pubsub to a compatible grpc module instance', () => {
    runInstall('google-cloud-pubsub')

    const manifest = require(path.join(versionsDir, '@google-cloud', 'pubsub@1.2.0', 'package.json'))
    assert.strictEqual(semver.subset(manifest.dependencies['@grpc/grpc-js'], '~1.3.6'), true)
    const pubsub = require(path.join(versionsDir, '@google-cloud', 'pubsub@1.2.0'))
    const grpcVersion = JSON.parse(fs.readFileSync(pubsub.pkgJsonPath('@grpc/grpc-js'), 'utf8')).version
    assert.strictEqual(semver.satisfies(grpcVersion, '~1.3.6'), true)
    const directGrpcPath = fs.realpathSync(pubsub.getPath('@grpc/grpc-js'))
    const pubsubGrpcPath = fs.realpathSync(createRequire(pubsub.getPath()).resolve('@grpc/grpc-js'))
    assert.strictEqual(pubsubGrpcPath, directGrpcPath)

    const latestPubsub = require(path.join(versionsDir, '@google-cloud', 'pubsub'))
    const latestRequire = createRequire(latestPubsub.getPath())
    const gaxRequire = createRequire(latestRequire.resolve('google-gax'))
    const apiRequire = createRequire(latestRequire.resolve('@google-cloud/pubsub-api'))
    const apiGaxRequire = createRequire(apiRequire.resolve('google-gax'))
    assert.strictEqual(gaxRequire.resolve('@grpc/grpc-js'), apiGaxRequire.resolve('@grpc/grpc-js'))
  })

  it('makes the Bedrock HTTP handler reachable from its sandbox', () => {
    runInstall('aws-sdk')

    const bedrockFolder = path.join(versionsDir, '@aws-sdk', 'client-bedrock-runtime@3.422.0')
    const manifest = require(path.join(bedrockFolder, 'package.json'))
    const injected = manifest.dependencies['@smithy/node-http-handler']
    const bedrock = require(bedrockFolder)
    const declared = JSON.parse(fs.readFileSync(bedrock.pkgJsonPath(), 'utf8'))
      .dependencies['@smithy/node-http-handler']
    // Not just a valid range: `*` is valid and is what broke this. The injected range has to stay inside the range
    // the client itself declares, otherwise the newest handler is grafted onto this v2-era client and its own
    // `@smithy/core` resolves independently, so `get()` below fails on whichever majors happen to collide that day.
    assert.strictEqual(semver.subset(injected, declared), true)
    bedrock.get('@smithy/node-http-handler')
  })

  it('loads Moleculer with its undeclared Bluebird dependency', () => {
    runInstall('moleculer')

    const moleculer = require(path.join(versionsDir, 'moleculer'))
    moleculer.get()
    assert.strictEqual(moleculer.get('bluebird').version, '3.7.2')
  })

  it('preserves the Claude Agent SDK zod peer major', () => {
    runInstall('claude-agent-sdk')

    const sdk = require(path.join(versionsDir, '@anthropic-ai', 'claude-agent-sdk'))
    sdk.get()
    assert.strictEqual(semver.major(sdk.get('zod/package.json').version), 4)
  })

  it('keeps scoped package identities portable across path separators', () => {
    const preload = path.join(wrapperDirectory, 'windows-package-separators.js')
    fs.writeFileSync(preload, `
const path = require('node:path')
const nativeJoin = path.join
path.posix = { ...path.posix, join: nativeJoin }
/**
 * @param {...string} parts
 */
path.join = function join (...parts) {
  return parts[0].startsWith('@') ? path.win32.join(...parts) : nativeJoin(...parts)
}
`)

    runInstall('google-cloud-vertexai', undefined, undefined, {
      NODE_OPTIONS: `--require=${preload}`,
    })

    const manifest = require(path.join(versionsDir, '@google-cloud', 'vertexai', 'package.json'))
    assert.ok(manifest.dependencies['google-auth-library'], 'expected the scoped workspace to receive its dependency')
    assert.strictEqual(semver.subset(manifest.dependencies['google-auth-library'], '^9.0.0'), true)
  })

  it('trusts the transitive native builder required by pg-native', () => {
    runInstall('pg')

    assert.ok(readVersionsManifest().trustedDependencies.includes('libpq'))
  })

  it('loads Q across its supported versions without transitive overrides', () => {
    runInstall('q')

    for (const version of ['1.0.0', '1', '2.0.0', '2']) {
      require(path.join(versionsDir, `q@${version}`)).get()
    }
  })
})

/**
 * @returns {{ trustedDependencies: string[] }}
 */
function readVersionsManifest () {
  return JSON.parse(fs.readFileSync(path.join(versionsDir, 'package.json'), 'utf8'))
}

/**
 * @param {string} plugin
 * @param {string} [binDirectory]
 * @param {string} [traceFile]
 * @param {Record<string, string | undefined>} [env]
 * @returns {import('node:child_process').SpawnSyncReturns<string>}
 */
function runInstall (plugin, binDirectory, traceFile, env) {
  const result = spawnInstall(plugin, {
    PATH: `${binDirectory ?? wrapperDirectory}:${process.env.PATH}`,
    ...(traceFile && { DD_TEST_PACKAGE_MANAGER_TRACE_FILE: traceFile }),
    ...env,
  })

  assert.strictEqual(
    result.status,
    0,
    `install_plugin_modules.js exited with status ${result.status} (signal ${result.signal}).\n` +
      `--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`
  )
  return result
}

/**
 * @param {string} plugin
 * @param {Record<string, string | undefined>} [env]
 * @returns {import('node:child_process').SpawnSyncReturns<string>}
 */
function spawnInstall (plugin, env = {}) {
  return spawnSync(process.execPath, [installScript], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      PLUGINS: plugin,
      PATH: `${wrapperDirectory}:${process.env.PATH}`,
      ...env,
    },
  })
}

function createPackageManagerWrappers () {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'dd-trace-bun-wrapper-'))
  const bunWrapper = path.join(directory, 'bun')
  fs.writeFileSync(bunWrapper, String.raw`#!${process.execPath}
'use strict'

const { spawnSync } = require('node:child_process')
const { appendFileSync, existsSync, writeFileSync } = require('node:fs')

const args = process.argv.slice(2)
if (process.env.DD_TEST_PACKAGE_MANAGER_TRACE_FILE) {
  appendFileSync(process.env.DD_TEST_PACKAGE_MANAGER_TRACE_FILE, JSON.stringify(['bun', ...args]) + '\n')
}
if (process.env.DD_TEST_FAIL_BUN_UPDATE === 'true' && args[0] === 'update') process.exit(1)
if (process.env.DD_TEST_FAIL_BUN_INSTALL === 'true' && args[0] === 'install') process.exit(1)
if (process.env.DD_TEST_FAIL_BUN_INSTALL_ONCE_FILE &&
    args[0] === 'install' &&
    !existsSync(process.env.DD_TEST_FAIL_BUN_INSTALL_ONCE_FILE)) {
  writeFileSync(process.env.DD_TEST_FAIL_BUN_INSTALL_ONCE_FILE, '')
  process.exit(1)
}
const result = spawnSync(${JSON.stringify(bunBinary)}, args, { stdio: 'inherit' })
if (result.error) throw result.error
process.exit(result.status ?? 1)
`)
  fs.chmodSync(bunWrapper, 0o755)

  fs.symlinkSync(process.execPath, path.join(directory, path.basename(process.execPath)))

  for (const packageManager of ['npm', 'yarn']) {
    const wrapper = path.join(directory, packageManager)
    fs.writeFileSync(wrapper, String.raw`#!${process.execPath}
'use strict'

const { appendFileSync } = require('node:fs')

if (process.env.DD_TEST_PACKAGE_MANAGER_TRACE_FILE) {
  appendFileSync(process.env.DD_TEST_PACKAGE_MANAGER_TRACE_FILE,
    JSON.stringify([${JSON.stringify(packageManager)}, ...process.argv.slice(2)]) + '\n')
}
process.exit(1)
`)
    fs.chmodSync(wrapper, 0o755)
  }
  return directory
}

function resolveBunBinary () {
  if (process.env.BUN_BIN) return process.env.BUN_BIN
  return resolveBinary('bun')
}

/**
 * @param {string} name
 */
function resolveBinary (name) {
  const result = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
  const located = result.stdout.trim()
  assert.ok(located, `could not locate ${name} on PATH (stderr: ${result.stderr.trim()})`)
  return located
}
