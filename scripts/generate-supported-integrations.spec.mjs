import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, it } from 'mocha'
import sinon from 'sinon'
import YAML from 'yaml'

const require = createRequire(import.meta.url)
const { getWebdriverioVersions } = require('../integration-tests/webdriverio/versions')
const { dependencies } = require('../packages/dd-trace/test/plugins/versions/package.json')
const repositoryDirectory = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const generatorPath = path.join(repositoryDirectory, 'scripts/generate-supported-integrations.js')
const {
  generateSupportedIntegrations,
  writeSupportedIntegrations,
} = require('./generate-supported-integrations')

const nodeAliases = {
  ...dependencies,
  'node-28': 'npm:node@28.0.0',
}
const [node18, node20, node22, node24, node26] = [18, 20, 22, 24, 26].map(major =>
  dependencies[`node-${major}`].replace('npm:node@', '')
)

const mariadbPackageVersions = ['2.5.6', '3.0.0', '3.1.0', '3.4.0', '3.4.5', '3.5.1', '3.5.2', '3.5.3', '3.5.4']

describe('generate supported integrations', () => {
  it('shares the default, oldest, latest, and explicit WebdriverIO selections', () => {
    assert.deepStrictEqual(getWebdriverioVersions(), ['9.0.0', 'latest'])
    assert.deepStrictEqual(getWebdriverioVersions('oldest'), ['9.0.0'])
    assert.deepStrictEqual(getWebdriverioVersions('latest'), ['latest'])
    assert.deepStrictEqual(getWebdriverioVersions('9.1.0'), ['9.1.0'])
  })

  it('intersects the release line and workflow Node.js ranges', async () => {
    const { rows } = await generateSupportedIntegrations({
      packageInfo: { engines: { node: '>=22' }, nodeMaxMajor: 27 },
      versions: nodeAliases,
      nodeRange: '>=24',
      plugins: new Map([['http', 'http']]),
      instrumentations: new Map(),
      getPackageVersions: () => Promise.reject(new Error('Node.js built-ins do not use npm metadata')),
    })

    assert.deepStrictEqual(rows, [{
      libraryName: 'node:http',
      integrationName: 'http',
      autoInstrumented: true,
      versions: [{
        testedRuntimes: {
          node: [node26],
        },
        supportedRange: '*',
        tested: [],
      }],
    }])
  })

  it('does not treat unselected release aliases as test runs', async () => {
    const { rows } = await generateSupportedIntegrations({
      packageInfo: { engines: { node: '>=24' } },
      versions: nodeAliases,
      plugins: new Map([['http', 'http']]),
      instrumentations: new Map(),
      getPackageVersions: () => Promise.reject(new Error('Node.js built-ins do not use npm metadata')),
    })

    assert.deepStrictEqual(rows[0].versions[0].testedRuntimes.node, [node26])
  })

  it('uses the tested package versions active on each Node.js line', async () => {
    const { rows } = await generateSupportedIntegrations({
      nodeVersions: [
        node18,
        node26,
      ],
      plugins: new Map([['express', 'express']]),
      instrumentations: new Map([
        [node18, new Map([['express', [{ versions: ['>=4 <5'] }]]])],
        [node26, new Map([['express', [{ versions: ['>=4 <6'], node: '>=26' }]]])],
      ]),
      getPackageVersions: dependency => {
        assert.strictEqual(dependency, 'express')
        return Promise.resolve(['4.0.0', '4.22.1', '5.2.1', '6.0.0'])
      },
    })

    assert.deepStrictEqual(rows, [{
      libraryName: 'express',
      integrationName: 'express',
      autoInstrumented: true,
      versions: [{
        testedRuntimes: {
          node: [node26],
        },
        supportedRange: '>=4 <6',
        tested: ['4.0.0', '4.22.1', '5.2.1'],
      }, {
        testedRuntimes: {
          node: [node18],
        },
        supportedRange: '>=4 <5',
        tested: ['4.0.0', '4.22.1'],
      }],
    }])
  })

  it('includes versioned integration tests without capping declared support', async () => {
    const nodeVersions = [
      node20,
      node24,
      node26,
    ]
    const plugins = new Map([
      ['@azure/event-hubs', 'azure-event-hubs'],
      ['@azure/service-bus', 'azure-service-bus'],
    ])
    const { rows } = await generateSupportedIntegrations({
      nodeVersions,
      plugins,
      instrumentations: new Map(nodeVersions.map(nodeVersion =>
        [nodeVersion, new Map([...plugins.keys()].map(name =>
          [name, [{ versions: [name === '@azure/service-bus' ? '>=7.0.0' : '>=6.0.0'] }]]
        ))]
      )),
      getPackageVersions: dependency => Promise.resolve(dependency === '@azure/service-bus'
        ? ['7.0.0', '7.0.4']
        : ['6.0.0', '6.0.4']),
    })

    assert.deepStrictEqual(rows.map(row => row.integrationName), ['azure-event-hubs', 'azure-service-bus'])
    for (const row of rows) {
      const major = row.integrationName === 'azure-service-bus' ? 7 : 6
      assert.deepStrictEqual(row.versions, [{
        testedRuntimes: { node: [node26, node24] },
        supportedRange: `>=${major}.0.0`,
        tested: [`${major}.0.0`, `${major}.0.4`],
      }])
    }
  })

  it('removes ranges covered by another active declaration', async () => {
    const { rows } = await generateSupportedIntegrations({
      nodeVersions: [node26],
      plugins: new Map([['express', 'express']]),
      instrumentations: new Map([
        [node26, new Map([['express', [
          { versions: ['>=4'] },
          { versions: ['4'] },
          { versions: ['>=4.0.0 <4.3.0'] },
          { versions: ['>=4.3.0 <5.0.0'] },
          { versions: ['>=5.0.0'] },
        ]]])],
      ]),
      getPackageVersions: () => Promise.resolve(['4.0.0', '4.2.0', '4.3.0', '4.22.1', '5.0.0', '5.2.1']),
    })

    assert.strictEqual(rows[0].versions[0].supportedRange, '>=4')
  })

  it('keeps the first of two equivalent active ranges', async () => {
    const { rows } = await generateSupportedIntegrations({
      nodeVersions: [node26],
      plugins: new Map([['express', 'express']]),
      instrumentations: new Map([
        [node26, new Map([['express', [
          { versions: ['4'] },
          { versions: ['>=4 <5'] },
        ]]])],
      ]),
      getPackageVersions: () => Promise.resolve(['4.0.0', '4.22.1']),
    })

    assert.strictEqual(rows[0].versions[0].supportedRange, '4')
  })

  it('omits dependencies without instrumentation on a tested runtime', async () => {
    const { rows } = await generateSupportedIntegrations({
      nodeVersions: [node26],
      plugins: new Map([['express', 'express']]),
      instrumentations: new Map(),
      getPackageVersions: () => Promise.reject(new Error('Dependencies without hooks do not use npm metadata')),
    })

    assert.deepStrictEqual(rows, [])
  })

  it('omits Node.js lines outside an instrumentation declaration gate', async () => {
    const declarations = [{ versions: ['>=4 <5'], node: '>=26' }]
    const { rows } = await generateSupportedIntegrations({
      nodeVersions: [
        node18,
        node26,
      ],
      plugins: new Map([['express', 'express']]),
      instrumentations: testInstrumentations([node18, node26], { express: declarations }),
      getPackageVersions: () => Promise.resolve(['4.0.0', '4.22.1']),
    })

    assert.deepStrictEqual(rows[0].versions[0].testedRuntimes.node, [node26])
  })

  it('applies runtime-specific test exclusions to each simulated Node.js version', async () => {
    await withTestWorkflow({
      jobs: {
        selected: {
          env: { PLUGINS: 'avsc|grpc' },
          steps: [{ uses: './.github/actions/node', with: { version: '>=24 <26' } }, {
            run: 'npm run test:plugins:ci',
          }],
        },
      },
    }, async () => {
      const nodeVersions = [node24, '25.0.0']
      const { rows } = await generateSupportedIntegrations({
        nodeVersions,
        plugins: new Map([['avsc', 'avsc'], ['@grpc/grpc-js', 'grpc']]),
        instrumentations: testInstrumentations(nodeVersions, {
          avsc: [{ versions: ['>=5.0.0'] }],
          '@grpc/grpc-js': [{ versions: ['>=1.0.3'] }],
        }),
        getPackageVersions: dependency => Promise.resolve(dependency === 'avsc'
          ? ['5.0.0', '5.7.9']
          : ['1.0.3', '1.1.3', '1.1.4', '1.14.7']),
      })

      assert.deepStrictEqual(rows[0].versions, [
        { testedRuntimes: { node: ['25.0.0'] }, supportedRange: '>=5.0.0', tested: ['5.7.9'] },
        { testedRuntimes: { node: [node24] }, supportedRange: '>=5.0.0', tested: ['5.0.0', '5.7.9'] },
      ])
      assert.deepStrictEqual(rows[1].versions, [
        { testedRuntimes: { node: ['25.0.0'] }, supportedRange: '>=1.0.3', tested: ['1.14.7'] },
        {
          testedRuntimes: { node: [node24] },
          supportedRange: '>=1.0.3',
          tested: ['1.0.3', '1.14.7'],
        },
      ])
    })
  })

  it('uses the Kafka CI runtime and package ranges without narrowing declared support', async () => {
    const declarations = [{ versions: ['>=1.0.0'] }]
    const { rows } = await generateSupportedIntegrations({
      nodeVersions: [
        node22,
        node24,
        node26,
      ],
      plugins: new Map([['@confluentinc/kafka-javascript', 'confluentinc-kafka-javascript']]),
      instrumentations: testInstrumentations([node22, node24, node26], {
        '@confluentinc/kafka-javascript': declarations,
      }),
      getPackageVersions: () => Promise.resolve(['1.0.0', '1.3.2', '1.4.0', '1.11.0']),
    })

    assert.deepStrictEqual(rows[0].versions, [{
      testedRuntimes: { node: [node24] },
      supportedRange: '>=1.0.0',
      tested: ['1.4.0', '1.11.0'],
    }, {
      testedRuntimes: { node: [node22] },
      supportedRange: '>=1.0.0',
      tested: ['1.0.0', '1.11.0'],
    }])
  })

  it('uses alias matrices and included ranges instead of advertising untested runtimes', async () => {
    const declarations = [{ versions: ['>=4.0.0'] }]
    const nodeVersions = [
      node22,
      node24,
      node26,
    ]
    const { rows } = await generateSupportedIntegrations({
      nodeVersions,
      plugins: new Map([['aerospike', 'aerospike']]),
      instrumentations: testInstrumentations(nodeVersions, { aerospike: declarations }),
      getPackageVersions: () => Promise.resolve([
        '4.0.0', '4.0.5', '5.0.0', '5.12.1', '5.13.2', '6.0.0', '6.7.1', '7.0.1',
      ]),
    })

    assert.deepStrictEqual(rows.flatMap(row => row.versions.flatMap(version => version.testedRuntimes.node)),
      [node22])
    assert.ok(!rows[0].versions[0].tested.includes('4.0.0'))
    assert.strictEqual(rows[0].versions[0].supportedRange, '>=4.0.0')
  })

  it('reports Couchbase versions only on the Node.js lines that test them', async () => {
    const nodeVersions = [
      node18,
      node22,
      node24,
      node26,
    ]
    const { rows } = await generateSupportedIntegrations({
      nodeVersions,
      plugins: new Map([['couchbase', 'couchbase']]),
      instrumentations: testInstrumentations(nodeVersions, { couchbase: [{ versions: ['>=4.2.0'] }] }),
      getPackageVersions: () => Promise.resolve(['4.2.0', '4.7.2', '4.8.0']),
    })

    assert.deepStrictEqual(rows, [{
      libraryName: 'couchbase',
      integrationName: 'couchbase',
      autoInstrumented: true,
      versions: [{
        testedRuntimes: { node: [node24] },
        supportedRange: '>=4.2.0',
        tested: ['4.8.0'],
      }, {
        testedRuntimes: { node: [node18] },
        supportedRange: '>=4.2.0',
        tested: ['4.2.0', '4.7.2'],
      }],
    }])
  })

  it('uses include-only matrices and resolves composite action inputs', async () => {
    const nodeVersions = [
      node18,
      node20,
      node24,
      node26,
    ]
    const plugins = new Map([['@prisma/client', 'prisma'], ['mariadb', 'mariadb'], ['pino', 'pino']])
    const { rows } = await generateSupportedIntegrations({
      nodeVersions,
      plugins,
      instrumentations: new Map(nodeVersions.map(nodeVersion =>
        [nodeVersion, new Map([...plugins.keys()].map(name =>
          [name, [{ versions: [name === 'mariadb' ? '>=3.0.0' : '6.1.0'] }]]
        ))]
      )),
      getPackageVersions: dependency => Promise.resolve(dependency === 'mariadb'
        ? mariadbPackageVersions
        : ['6.1.0', '6.9.0', '7.0.0']),
    })

    const runtimes = name => rows.find(row => row.integrationName === name).versions.flatMap(version =>
      version.testedRuntimes.node
    )
    assert.deepStrictEqual(runtimes('prisma'), [node26, node18])
    assert.deepStrictEqual(runtimes('mariadb'), [node26, node18])
    assert.deepStrictEqual(runtimes('pino'), [node26, node20])
  })

  it('applies matrix exclusions, re-inclusions, step conditions, and package filters', async () => {
    await withTestWorkflow({
      jobs: {
        selected: {
          strategy: {
            matrix: {
              version: [22, 24],
              range: ['>=4 <5'],
              exclude: [{ version: 24 }],
              include: [{ version: 24, range: '>=5 <6' }, { version: 22, extra: true }],
            },
          },
          env: {
            PLUGINS: 'express',
            PACKAGE_NAMES: workflowExpression('matrix.packages'),
            PACKAGE_VERSION_RANGE: workflowExpression('matrix.range'),
          },
          steps: [{ uses: './.github/actions/node', with: { version: workflowExpression('matrix.version') } }, {
            if: "matrix.version != '24' || matrix.extra == 'true'",
            run: 'npm run test:plugins:ci',
          }, {
            if: "matrix.version == '24' && matrix.extra != 'true'",
            run: 'npm run test:instrumentations:ci',
          }],
        },
        filtered: {
          env: { PLUGINS: 'express', PACKAGE_NAMES: 'other' },
          steps: [{ uses: './.github/actions/node', with: { version: 22 } }, {
            run: 'npm run test:plugins:ci',
          }, { uses: './.github/actions/node' }, {
            run: 'npm run test:plugins:ci',
          }],
        },
      },
    }, async () => {
      const { rows } = await generateSupportedIntegrations(workflowOptions())
      assert.deepStrictEqual(rows[0].versions, [{
        testedRuntimes: { node: [node24] }, supportedRange: '>=4 <6', tested: ['5.0.0', '5.2.1'],
      }, {
        testedRuntimes: { node: [node22] }, supportedRange: '>=4 <6', tested: ['4.0.0', '4.22.1'],
      }])
    })
  })

  it('uses the default Vitest browser pin and honors the legacy override', async () => {
    await withTestWorkflow({
      jobs: {
        browser: {
          strategy: {
            matrix: {
              include: [
                { version: 'maintenance', legacy: '1' },
                { version: 'active', legacy: '0' },
              ],
            },
          },
          steps: [{ uses: './.github/actions/node', with: { version: workflowExpression('matrix.version') } }, {
            run: 'npm run test:integration:vitest:coverage',
            env: { SPEC: 'vitest.browser', VITEST_BROWSER_LEGACY: workflowExpression('matrix.legacy') },
          }],
        },
      },
    }, async () => {
      const nodeVersions = [node20, node24]
      const { rows } = await generateSupportedIntegrations({
        nodeVersions,
        plugins: new Map([['vitest', 'vitest']]),
        instrumentations: testInstrumentations(nodeVersions, { vitest: [{ versions: ['>=1.6.0'] }] }),
        getPackageVersions: () => Promise.resolve(['3.2.6', dependencies.vitest]),
      })
      assert.deepStrictEqual(rows[0].versions, [{
        testedRuntimes: { node: [node24] }, supportedRange: '>=1.6.0', tested: [dependencies.vitest],
      }, {
        testedRuntimes: { node: [node20] }, supportedRange: '>=1.6.0', tested: ['3.2.6'],
      }])
    })
  })

  for (const [name, setup, expected] of [
    ['runtime expressions', { uses: './.github/actions/node', with: { version: workflowExpression('env.CUSTOM') } },
      /Unsupported test workflow expression/],
    ['conditions', { uses: './.github/actions/node', if: 'unknown()', with: { version: 22 } },
      /Unsupported test workflow condition/],
    ['versions', { uses: './.github/actions/node', with: { version: 'unknown' } }, /Invalid test Node.js version/],
    ['missing setup', undefined, /Test workflow runs without an explicit Node.js version/],
  ]) {
    it(`rejects unknown workflow ${name}`, async () => {
      await withTestWorkflow({
        jobs: {
          selected: {
            env: { PLUGINS: 'express' },
            steps: [...(setup ? [setup] : []), { run: 'npm run test:plugins:ci' }],
          },
        },
      }, async () => {
        await assert.rejects(generateSupportedIntegrations(workflowOptions()), expected)
      })
    })
  }

  it('resolves CI aliases from manifest dependencies before Node.js is on PATH', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'dd-node-alias-'))
    const setup = YAML.parse(readFileSync(path.join(repositoryDirectory,
      '.github/actions/node/setup/action.yml'), 'utf8'))
    const script = setup.runs.steps.find(step => step.id === 'node-version').with.script
    const output = path.join(directory, 'output')
    const envOutput = path.join(directory, 'env')
    const resolve = (alias, workspace, latestVersion = '') => {
      rmSync(output, { force: true })
      return spawnSync(process.execPath, ['-e', script], {
        cwd: repositoryDirectory,
        env: {
          ...process.env,
          PATH: directory,
          VERSION: alias,
          LATEST_VERSION: latestVersion,
          GITHUB_WORKSPACE: workspace,
          GITHUB_OUTPUT: output,
          GITHUB_ENV: envOutput,
        },
        encoding: 'utf8',
      })
    }
    try {
      for (const [alias, expected] of Object.entries({
        '22-pinned': node22,
        eol: '16',
        oldest: node18,
        maintenance: node20,
        active: node24,
        latest: node26,
        22: '22',
      })) {
        const result = resolve(alias, repositoryDirectory)
        assert.strictEqual(result.status, 0, result.stderr)
        assert.strictEqual(readFileSync(output, 'utf8'), `version=${expected}\n`, alias)
      }
      const sparse = resolve('maintenance', directory)
      assert.strictEqual(sparse.status, 0, sparse.stderr)
      assert.strictEqual(readFileSync(output, 'utf8'), 'version=20\n')

      const pinned = resolve('22-pinned', repositoryDirectory, '27.0.0-nightly')
      assert.strictEqual(pinned.status, 0, pinned.stderr)
      assert.strictEqual(readFileSync(output, 'utf8'), `version=${node22}\n`)
      assert.strictEqual(existsSync(envOutput), false)
      const custom = resolve('latest', directory, '27.0.0-nightly')
      assert.strictEqual(custom.status, 0, custom.stderr)
      assert.strictEqual(readFileSync(output, 'utf8'), 'version=27.0.0-nightly\n')
      assert.strictEqual(readFileSync(envOutput, 'utf8'), 'DD_INJECT_FORCE=true\n')

      const manifest = path.join(directory, 'packages/dd-trace/test/plugins/versions/package.json')
      mkdirSync(path.dirname(manifest), { recursive: true })
      const pins = { 'node-22': dependencies['node-22'] }
      const devDependencies = { 'node-22': 'npm:node@22.0.0' }
      for (const data of [
        JSON.stringify({ dependencies: pins }),
        JSON.stringify({ devDependencies, dependencies: pins }, undefined, 2),
      ]) {
        writeFileSync(manifest, data)
        const result = resolve('22-pinned', directory)
        assert.strictEqual(result.status, 0, result.stderr)
        assert.strictEqual(readFileSync(output, 'utf8'), `version=${node22}\n`)
      }
      for (const dependencies of [{}, { 'node-22': 'npm:node@22' }]) {
        writeFileSync(manifest, JSON.stringify({ devDependencies, dependencies }))
        const invalid = resolve('22-pinned', directory)
        assert.strictEqual(existsSync(output), false)
        assert.strictEqual(invalid.status, 1)
        assert.match(invalid.stderr, /Missing or invalid node-22 pin/)
      }

      rmSync(manifest)
      mkdirSync(manifest)
      const unreadable = resolve('22-pinned', directory)
      assert.strictEqual(existsSync(output), false)
      assert.strictEqual(unreadable.status, 1)
      assert.match(unreadable.stderr, /EISDIR/)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('merges matching test externals and applies their runtime gates only to tested coverage', async () => {
    const declarations = [{ versions: ['>=3.0.0'] }]
    const { rows } = await generateSupportedIntegrations({
      nodeVersions: [
        node18,
        node26,
      ],
      plugins: new Map([['mariadb', 'mariadb']]),
      instrumentations: testInstrumentations([node18, node26], { mariadb: declarations }),
      getPackageVersions: () => Promise.resolve(mariadbPackageVersions),
    })

    assert.deepStrictEqual(rows[0].versions, [{
      testedRuntimes: { node: [node26] },
      supportedRange: '>=3.0.0',
      tested: ['2.5.6', '3.0.0', '3.1.0', '3.4.0', '3.4.5', '3.5.1', '3.5.2', '3.5.3', '3.5.4'],
    }, {
      testedRuntimes: { node: [node18] },
      supportedRange: '>=3.0.0',
      tested: ['2.5.6', '3.0.0', '3.1.0', '3.4.0', '3.4.5', '3.5.1', '3.5.2', '3.5.4'],
    }])
  })

  it('does not let test externals enable an inactive instrumentation declaration', async () => {
    const declarations = [{ versions: ['>=3.0.0'], node: '>=20' }]
    const { rows } = await generateSupportedIntegrations({
      nodeVersions: [node18],
      plugins: new Map([['mariadb', 'mariadb']]),
      instrumentations: testInstrumentations([node18], { mariadb: declarations }),
      getPackageVersions: () => Promise.resolve(mariadbPackageVersions),
    })

    assert.deepStrictEqual(rows, [])
  })

  it('reports npm metadata request failures', async () => {
    const fetch = sinon.stub(globalThis, 'fetch').resolves({
      ok: false,
      status: 404,
      statusText: 'Not Found',
    })

    try {
      await assert.rejects(generateSupportedIntegrations({
        nodeVersions: [node22],
        plugins: new Map([['missing-package', 'missing-package']]),
        instrumentations: new Map([
          [node22, new Map([['missing-package', [{ versions: ['1.0.0'] }]]])],
        ]),
      }), /Could not read npm metadata for 'missing-package': 404 Not Found/)
    } finally {
      fetch.restore()
    }
  })

  it('applies the Cucumber latest runtime gate without suppressing explicit versions', async () => {
    await withTestWorkflow({
      jobs: {
        selected: {
          steps: [{ uses: './.github/actions/node', with: { version: '>=22 <28' } }, {
            run: 'npm run test:integration:cucumber:coverage',
            env: { CUCUMBER_VERSION: 'latest' },
          }, {
            run: 'npm run test:integration:cucumber:coverage',
            env: { CUCUMBER_VERSION: '7.0.0' },
          }],
        },
      },
    }, async () => {
      const nodeVersions = [node22, '23.0.0', node24, '25.0.0', '27.0.0']
      const { rows } = await generateSupportedIntegrations({
        nodeVersions,
        plugins: new Map([['@cucumber/cucumber', 'cucumber']]),
        instrumentations: testInstrumentations(nodeVersions, {
          '@cucumber/cucumber': [{ versions: ['>=7'] }],
        }),
        getPackageVersions: () => Promise.resolve(['7.0.0', '13.3.0']),
      })

      assert.deepStrictEqual(rows[0].versions, [{
        supportedRange: '>=7',
        tested: ['7.0.0', '13.3.0'],
        testedRuntimes: { node: ['27.0.0', node24, node22] },
      }, {
        supportedRange: '>=7',
        tested: ['7.0.0'],
        testedRuntimes: { node: ['25.0.0', '23.0.0'] },
      }])
    })
  })

  it('reports a tested version missing from npm metadata', async () => {
    const fetch = sinon.stub(globalThis, 'fetch').resolves({
      ok: true,
      json: () => Promise.resolve({}),
    })

    try {
      await assert.rejects(generateSupportedIntegrations({
        nodeVersions: [node26],
        plugins: new Map([['express', 'express']]),
        instrumentations: new Map([
          [node26, new Map([['express', [{ versions: ['1.0.0'] }]]])],
        ]),
      }), /Could not resolve 'express@1\.0\.0' from npm metadata/)
    } finally {
      fetch.restore()
    }
  })

  it('rejects an invalid workflow Node.js range', async () => {
    await assert.rejects(generateSupportedIntegrations({
      packageInfo: { engines: { node: '>=22' }, nodeMaxMajor: 27 },
      versions: nodeAliases,
      nodeRange: 'invalid',
    }), /Invalid Node\.js version range: invalid/)
  })

  it('rejects a workflow Node.js range with no tested versions', async () => {
    await assert.rejects(generateSupportedIntegrations({
      packageInfo: { engines: { node: '>=22' }, nodeMaxMajor: 27 },
      versions: nodeAliases,
      nodeRange: '>=27 <28',
    }), /No tested Node\.js versions satisfy '>=22 <27' and '>=27 <28'/)
  })

  it('rejects a missing workflow Node.js range value from the CLI', () => {
    for (const args of [['--node-range'], ['--node-range', '--node-range']]) {
      const result = spawnSync(process.execPath, [generatorPath, ...args], { encoding: 'utf8' })

      assert.strictEqual(result.status, 1)
      assert.match(result.stderr, /--node-range requires a semver range/)
    }
  })

  it('writes the JSON artifact', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'dd-supported-versions-'))
    const outputPath = path.join(directory, 'supported_versions.json')
    const options = {
      nodeVersions: [node26],
      plugins: new Map([['fs', 'fs']]),
      instrumentations: new Map(),
      getPackageVersions: () => Promise.reject(new Error('Node.js built-ins do not use npm metadata')),
      outputPath,
    }

    try {
      await writeSupportedIntegrations(options)
      const output = readFileSync(outputPath, 'utf8')
      assert.match(output, /^\[\n {4}\{\n {8}"libraryName": "node:fs"/)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

/**
 * @param {string[]} nodeVersions
 * @param {Record<string, import('./generate-supported-integrations').InstrumentationDeclaration[]>} declarations
 */
function testInstrumentations (nodeVersions, declarations) {
  const byDependency = new Map(Object.entries(declarations))
  return new Map(nodeVersions.map(version => [version, byDependency]))
}

/**
 * @param {object} workflow
 * @param {() => Promise<void>} check
 */
async function withTestWorkflow (workflow, check) {
  const source = readFileSync(path.join(repositoryDirectory, '.github/workflows/apm-integrations.yml'), 'utf8')
  const parse = YAML.parse
  const stub = sinon.stub(YAML, 'parse').callsFake(value => value === source ? workflow : parse(value))
  try {
    await check()
  } finally {
    stub.restore()
  }
}

function workflowOptions () {
  const declarations = [{ versions: ['>=4 <6'] }]
  return {
    nodeVersions: [node22, node24],
    plugins: new Map([['express', 'express']]),
    instrumentations: testInstrumentations([node22, node24], { express: declarations }),
    getPackageVersions: () => Promise.resolve(['4.0.0', '4.22.1', '5.0.0', '5.2.1']),
  }
}

/**
 * @param {string} value
 */
function workflowExpression (value) {
  return `\${{ ${value} }}`
}
