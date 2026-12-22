'use strict'

// Development only: use a locally built SDK without changing published dependency pins.
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const { rspack } = require('../vendor/node_modules/@rspack/core')
const vendorConfig = require('../vendor/rspack.config')

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--help') {
  process.stdout.write('Usage: node scripts/prepare-openfeature-candidate.js --sdk-path <built SDK checkout>\n')
} else if (args.length === 2 && args[0] === '--sdk-path') {
  build(path.resolve(args[1]))
} else {
  throw new Error('Specify --sdk-path; build flagging-core and openfeature-node-server in that checkout first')
}

/** @param {string} sdkPath */
function build (sdkPath) {
  const nodePackage = path.join(sdkPath, 'packages/node-server')
  const corePackage = path.join(sdkPath, 'packages/core')
  const aliases = {
    '@datadog/openfeature-node-server$': path.join(nodePackage, 'cjs/index.js'),
    '@datadog/openfeature-node-server/rules-based$': path.join(nodePackage, 'cjs/rules-based.js'),
    '@datadog/flagging-core$': path.join(corePackage, 'cjs/index.js'),
    '@datadog/flagging-core/rules-based$': path.join(corePackage, 'cjs/rules-based-configuration-wire.js'),
  }
  const declarations = ['index.d.ts', 'rules-based.d.ts']
  for (const file of [...Object.values(aliases), ...declarations.map(name => path.join(nodePackage, name))]) {
    fs.accessSync(file, fs.constants.R_OK)
  }
  const nodeManifest = JSON.parse(fs.readFileSync(path.join(nodePackage, 'package.json'), 'utf8'))
  const coreManifest = JSON.parse(fs.readFileSync(path.join(corePackage, 'package.json'), 'utf8'))
  if (nodeManifest.name !== '@datadog/openfeature-node-server' || coreManifest.name !== '@datadog/flagging-core') {
    throw new Error('--sdk-path must identify the openfeature-js-client repository')
  }
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: sdkPath, encoding: 'utf8' })
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: sdkPath, encoding: 'utf8' })
  if (git.status !== 0 || status.status !== 0) throw new Error('Cannot identify the candidate SDK revision')
  const names = ['@datadog/openfeature-node-server', '@datadog/openfeature-node-server/rules-based']
  const config = {
    ...vendorConfig,
    entry: Object.fromEntries(names.map(name => [name, name])),
    resolve: { ...vendorConfig.resolve, alias: aliases },
    output: { ...vendorConfig.output, clean: false },
  }
  const compiler = rspack(config)
  compiler.run((error, stats) => {
    compiler.close(closeError => {
      if (error || closeError || stats?.hasErrors()) {
        process.stderr.write(String(error || closeError || stats.toString({ all: false, errors: true })) + '\n')
        process.exitCode = 1
        return
      }
      const output = path.join(config.output.path, '@datadog/openfeature-node-server')
      fs.copyFileSync(path.join(nodePackage, 'index.d.ts'), path.join(output, 'index.d.ts'))
      fs.copyFileSync(path.join(nodePackage, 'rules-based.d.ts'), path.join(output, 'rules-based/index.d.ts'))
      const bundles = Object.fromEntries(names.map(name => {
        const bytes = fs.readFileSync(path.join(config.output.path, name, 'index.js'))
        return [name, createHash('sha256').update(bytes).digest('hex')]
      }))
      const metadata = {
        revision: git.stdout.trim(),
        dirty: status.stdout.length > 0,
        nodeVersion: nodeManifest.version,
        coreVersion: coreManifest.version,
        bundles,
      }
      fs.writeFileSync(path.join(output, 'local-candidate.js'),
        `'use strict'\nmodule.exports = ${JSON.stringify(metadata, null, 2)}\n`)
      process.stdout.write(JSON.stringify(metadata, null, 2) + '\n')
      process.stdout.write('Candidate vendor bundles prepared. Published pins and lockfiles are unchanged.\n')
    })
  })
}
