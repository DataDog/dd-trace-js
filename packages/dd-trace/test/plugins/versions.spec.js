'use strict'

const assert = require('node:assert/strict')

const { describe, it } = require('mocha')
const proxyquire = require('proxyquire')
const { coerce, major, maxSatisfying } = require('semver')

const { getInstrumentation } = require('../setup/helpers/load-inst')
const externals = require('./externals')
const {
  brokenVersionReason,
  getVersionList,
  resolvePluginVersions,
} = require('./versions')

const latests = require('./versions/package.json').dependencies

const keys = (name, versions, nonConsecutive) =>
  getVersionList(name, versions, nonConsecutive).map(({ versionKey }) => versionKey)

const latestMajorKey = name => String(major(coerce(latests[name])))

describe('getCappedRange', () => {
  const { getCappedRange } = proxyquire('./versions', {
    './package.json': { dependencies: { example: '3.0.5' } },
  })

  for (const [range, expected] of [
    ['', '3.0.5'],
    ['latest', '3.0.5'],
    ['*', '<=3.0.5'],
    ['1.2.3 <2.3', '1.2.3 <2.3.0-0 <=3.0.5'],
    ['1.2 - 4.0', '>=1.2.0 <4.1.0-0 <=3.0.5'],
    ['1.2.3 - 4.0.0', '>=1.2.3 <=4.0.0 <=3.0.5'],
    ['^2 || >=3', '>=2.0.0 <3.0.0-0 <=3.0.5 || >=3.0.0 <=3.0.5'],
    ['>=3.0.5', '>=3.0.5 <=3.0.5'],
  ]) {
    it(`caps every branch of ${JSON.stringify(range)} at the canonical pin`, () => {
      assert.equal(getCappedRange('example', range), expected)
    })
  }

  for (const version of ['4.0.0', '=4.0.0', 'v4.0.0', '4.0.0-rc.1']) {
    it(`preserves the explicit version ${version} without requiring a pin`, () => {
      assert.equal(getCappedRange('unpinned', version), version)
    })
  }

  it('rejects an unpinned range', () => {
    assert.throws(() => getCappedRange('unpinned', '^1'), /Latest version for 'unpinned' needs to be defined/)
  })

  it('keeps the GraphQL JIT matrix on working releases of each compiler line', () => {
    const { getCappedRange } = require('./versions')
    const releases = ['0.8.11', '0.8.12', '0.9.5', '0.9.6', '0.10.1']
    for (const [range, expected] of [
      ['>=0.7.0 <0.8.5 || >=0.8.7 <0.9.0', '0.8.11'],
      ['>=0.9.1 <0.10.0', '0.9.5'],
      ['>=0.10.0 <0.11.0', '0.10.1'],
    ]) {
      assert.equal(maxSatisfying(releases, getCappedRange('graphql-jit', range)), expected)
    }
  })
})

describe('getVersionList', () => {
  it('collapses the wildcard to the latest major', () => {
    assert.deepEqual(keys('mongodb', ['*']), [latestMajorKey('mongodb')])
  })

  it('collapses equivalent exact-version notations to a single key', () => {
    assert.deepEqual(keys('mongodb', ['1.2.3', '=1.2.3', 'v1.2.3']), ['1.2.3'])
  })

  it('pins the floor and the major for a single-major range', () => {
    // `<3` caps the range to major 2, so only the pinned floor and the latest of major 2 are keys.
    assert.deepEqual(keys('mongodb', ['>=2 <3']), ['2.0.0', '2'])
  })

  it('covers the floor major and every major up to the range top', () => {
    // `<5` caps the top at major 4; the floor (2.0.0) is pinned and majors 2-4 each resolve to their latest.
    assert.deepEqual(keys('mongodb', ['>=2 <5']), ['2.0.0', '2', '3', '4'])
  })

  it('covers every major from the floor to the capped top', () => {
    // `<6` caps the top at major 5; the floor major's latest (1) is covered too, not only the newest of the range.
    assert.deepEqual(keys('mongodb', ['>=1 <6']), ['1.0.0', '1', '2', '3', '4', '5'])
  })

  it('keeps the declared range for a top major the range caps mid-way', () => {
    // `<=3.0.0` stops inside major 3, so a bare `3` (which resolves to the major's latest) would overshoot the
    // ceiling; the declared range is kept instead so it resolves to the newest version `<=3.0.0`.
    assert.deepEqual(keys('mongodb', ['>=2.1 <=3.0.0']), ['2.1.0', '2', '>=2.1 <=3.0.0'])
  })

  it('keeps a sub-major range as its own key', () => {
    // `>=4.0.0 <4.3.0` never spans major 4 in full, so there is no safe bare major; the floor and the range cover it.
    assert.deepEqual(keys('mongodb', ['>=4.0.0 <4.3.0']), ['4.0.0', '>=4.0.0 <4.3.0'])
  })

  it('de-duplicates a shared floor across multiple ranges', () => {
    assert.deepEqual(keys('mongodb', ['>=2 <3', '^2.0.0']), ['2.0.0', '2'])
  })

  it('consolidates the floor with the top major when the floor is the pinned latest', () => {
    // `>=<pinned latest>` floors at the newest version, so the bare top-major key resolves to that same version and is
    // dropped; the pinned package.json is what proves the two keys identical.
    assert.deepEqual(keys('mongodb', [`>=${latests.mongodb}`]), [latests.mongodb])
  })

  it('adds the floor, the floor major and the top major for non-consecutive packages', () => {
    // The middle majors may be unpublished, but the floor major (1) and the top major (5) both exist and are tested.
    assert.deepEqual(keys('mongodb', ['>=1 <6'], new Map([['mongodb', '>=2 <5']])), ['1.0.0', '1', '5'])
  })

  it('keeps every published major of graphql', () => {
    const publishedMajors = Array.from({ length: major(latests.graphql) - 13 }, (_, index) => String(index + 14))
    assert.deepEqual(keys('graphql', ['>=0.10']), ['0.10.0', '0', ...publishedMajors])
  })

  it('throws on an unparseable range', () => {
    assert.throws(() => getVersionList('mongodb', ['not-a-version']), /Invalid version range/)
  })

  it('throws on an empty entry', () => {
    assert.throws(() => getVersionList('mongodb', ['', '>=2 <3']), /Empty version entry/)
  })
})

describe('resolvePluginVersions', () => {
  const versionKeys = result => result.versionList.map(({ versionKey }) => versionKey)
  const declarations = [
    {
      versions: ['>=7'],
      node: '>=20.19.0',
    },
    {
      versions: ['5', '6'],
    },
  ]

  it('keeps stable Redis majors from the instrumentation declarations', () => {
    const declarations = getInstrumentation('redis').filter(({ name }) => name === '@redis/client')
    const result = resolvePluginVersions({ name: '@redis/client', declarations, env: {} })
    const stableMajors = Array.from({ length: major(latests['@redis/client']) - 4 }, (_, index) => String(index + 5))

    assert.deepEqual(versionKeys(result), ['1.1.0', '1', ...stableMajors])
  })

  for (const latest of ['7.0.1', '26.0.0']) {
    it(`keeps published OracleDB majors with the latest pinned to ${latest}`, () => {
      const { resolvePluginVersions } = proxyquire('./versions', {
        './package.json': { dependencies: { ...latests, oracledb: latest } },
      })
      const result = resolvePluginVersions({
        name: 'oracledb',
        declarations: getInstrumentation('oracledb'),
        env: {},
      })

      assert.deepEqual(versionKeys(result), ['5.0.0', '5', '6', '7', ...(latest === '26.0.0' ? ['26'] : [])])
      assert.equal(result.unversioned, '>=5')
    })
  }

  it('expands the declared versions and uses every active range for the unversioned folder', () => {
    const result = resolvePluginVersions({
      name: 'mongodb',
      declarations: [{ versions: ['>=2 <5'] }],
      env: {},
    })

    assert.deepEqual(versionKeys(result), ['2.0.0', '2', '3', '4'])
    assert.equal(result.unversioned, '>=2 <5')
  })

  it('includes declarations at the Node.js range boundary', () => {
    const result = resolvePluginVersions({
      name: 'mongodb',
      declarations: [{ versions: ['>=2 <5'], node: '>=22' }],
      nodeVersion: '22.0.0',
      env: {},
    })

    assert.deepEqual(versionKeys(result), ['2.0.0', '2', '3', '4'])
    assert.equal(result.unversioned, '>=2 <5')
  })

  it('excludes declarations outside the Node.js range before applying package range overrides', () => {
    const result = resolvePluginVersions({
      name: 'mongodb',
      declarations: [{ versions: ['>=2 <5'], node: '>=22' }],
      nodeVersion: '21.999.999',
      env: { PACKAGE_VERSION_RANGE: '>=3 <4' },
    })

    assert.deepEqual(result.versionList, [])
    assert.equal(result.unversioned, undefined)
  })

  it('throws on an invalid Node.js range', () => {
    assert.throws(
      () => resolvePluginVersions({
        name: 'mongodb',
        declarations: [{ versions: ['>=2 <5'], node: 'not-a-version' }],
        nodeVersion: '22.0.0',
        env: {},
      }),
      /Invalid Node.js version range/
    )
  })

  it('filters the installed keys by RANGE and follows the filtered tail', () => {
    const result = resolvePluginVersions({
      name: 'mongodb',
      declarations: [{ versions: ['>=1 <6'] }],
      env: { RANGE: '>=2.0.0 <4.0.0' },
    })

    assert.deepEqual(versionKeys(result), ['2', '3'])
    assert.equal(result.unversioned, '2 || 3')
    assert.equal(maxSatisfying(['2.12.0', '3.9.0'], result.unversioned), '3.9.0')
  })

  it('replaces the declared versions with PACKAGE_VERSION_RANGE when the module is honoured', () => {
    const result = resolvePluginVersions({
      name: 'mongodb',
      declarations: [{ versions: ['>=2 <5'] }],
      env: { PACKAGE_VERSION_RANGE: '>=3 <4' },
    })

    assert.deepEqual(versionKeys(result), ['3.0.0', '3'])
    assert.equal(result.unversioned, '>=3 <4')
  })

  it('ignores PACKAGE_VERSION_RANGE for a sibling external that must not be sharded', () => {
    const result = resolvePluginVersions({
      name: 'mongodb',
      declarations: [{ versions: ['>=2 <5'] }],
      honourEnvRange: false,
      env: { PACKAGE_VERSION_RANGE: '>=3 <4' },
    })

    assert.deepEqual(versionKeys(result), ['2.0.0', '2', '3', '4'])
    assert.equal(result.unversioned, '>=2 <5')
  })

  it('honours PACKAGE_VERSION_RANGE for the Supabase test package', () => {
    const result = resolvePluginVersions({
      name: '@supabase/supabase-js',
      declarations: externals.supabase,
      honourEnvRange: false,
      env: { PACKAGE_VERSION_RANGE: '=2.115.0' },
    })

    assert.deepEqual(versionKeys(result), ['2.115.0'])
    assert.equal(result.unversioned, '=2.115.0')
  })

  for (const [nodeVersion, expected] of [['22.11.999', '4.29.1'], ['22.12.0', '5.12.5']]) {
    it(`selects a compatible Fastify fixture for light-my-request on Node.js ${nodeVersion}`, () => {
      const result = resolvePluginVersions({
        name: 'fastify',
        declarations: externals['light-my-request'].filter(({ name }) => name === 'fastify'),
        nodeVersion,
        honourEnvRange: false,
        env: { PACKAGE_VERSION_RANGE: '6' },
      })

      assert.equal(maxSatisfying(['4.29.1', '5.12.5'], result.unversioned), expected)
    })
  }

  it('ignores the PACKAGE_VERSION_RANGE opt-in of a declaration outside the Node.js range', () => {
    const result = resolvePluginVersions({
      name: 'mongodb',
      declarations: [
        { versions: ['>=2 <5'] },
        { versions: ['>=5'], node: '>=22', honourEnvRange: true },
      ],
      nodeVersion: '21.999.999',
      honourEnvRange: false,
      env: { PACKAGE_VERSION_RANGE: '>=3 <4' },
    })

    assert.deepEqual(versionKeys(result), ['2.0.0', '2', '3', '4'])
    assert.equal(result.unversioned, '>=2 <5')
  })

  it('keeps the unversioned folder on the raw shard while RANGE narrows the installed keys', () => {
    const result = resolvePluginVersions({
      name: 'mongodb',
      declarations: [{ versions: ['>=1 <6'] }],
      env: { PACKAGE_VERSION_RANGE: '>=2 <5', RANGE: '>=3.0.0 <4.0.0' },
    })

    assert.deepEqual(versionKeys(result), ['3'])
    assert.equal(result.unversioned, '>=2 <5')
  })

  it('reports nothing in scope when no version is declared', () => {
    const result = resolvePluginVersions({ name: 'mongodb', declarations: [{}], env: {} })

    assert.deepEqual(result.versionList, [])
    assert.equal(result.unversioned, undefined)
  })

  it('reports nothing in scope when RANGE excludes every declared key', () => {
    const result = resolvePluginVersions({
      name: 'mongodb',
      declarations: [{ versions: ['>=2 <3'] }],
      env: { RANGE: '>=9.0.0 <10.0.0' },
    })

    assert.deepEqual(result.versionList, [])
    assert.equal(result.unversioned, undefined)
  })

  it('points the unversioned folder at the latest active declaration regardless of order', () => {
    const result = resolvePluginVersions({
      name: 'mongodb',
      declarations,
      nodeVersion: '20.19.0',
      env: {},
    })

    assert.deepEqual(
      versionKeys(result),
      ['7.0.0', '7', '5.0.0', '5', '6.0.0', '6']
    )
    assert.equal(maxSatisfying(['6.21.0', '7.2.0'], result.unversioned), '7.2.0')
  })

  it('excludes declarations unsupported by the current Node.js version', () => {
    const result = resolvePluginVersions({
      name: 'mongodb',
      declarations,
      nodeVersion: '20.18.0',
      env: {},
    })

    assert.deepEqual(
      versionKeys(result),
      ['5.0.0', '5', '6.0.0', '6']
    )
    assert.equal(result.unversioned, '5 || 6')
  })

  it('applies a package version override once across active declarations', () => {
    const result = resolvePluginVersions({
      name: 'mongodb',
      declarations,
      nodeVersion: '20.19.0',
      env: { PACKAGE_VERSION_RANGE: '>=6 <7' },
    })

    assert.deepEqual(
      versionKeys(result),
      ['6.0.0', '6']
    )
    assert.equal(result.unversioned, '>=6 <7')
  })
})

describe('brokenVersionReason', () => {
  const broken = { ai: [{ range: '>=4.1.0 <5.0.0', reason: 'no cassette' }] }

  it('returns the reason for a version inside a broken range', () => {
    assert.equal(brokenVersionReason('ai', '4.3.19', '26.2.0', broken), 'no cassette')
  })

  for (const { name, brokenVersion, workingVersion, brokenNode, workingNode } of [
    { name: 'hapi', brokenVersion: '17.0.0', workingVersion: '16.8.4', brokenNode: '15.0.0', workingNode: '14.21.3' },
    {
      name: '@hapi/hapi',
      brokenVersion: '20.3.0',
      workingVersion: '21.0.0',
      brokenNode: '15.0.0',
      workingNode: '14.21.3',
    },
    { name: 'avsc', brokenVersion: '5.0.0', workingVersion: '5.0.1', brokenNode: '25.0.0', workingNode: '24.16.0' },
    {
      name: '@grpc/grpc-js',
      brokenVersion: '1.1.4',
      workingVersion: '1.3.0',
      brokenNode: '25.0.0',
      workingNode: '24.16.0',
    },
    { name: 'undici', brokenVersion: '7.11.0', workingVersion: '7.10.0', brokenNode: '18.20.8', workingNode: '20.0.0' },
  ]) {
    it(`excludes only the incompatible ${name} and Node.js combination`, () => {
      for (const suffix of ['', '-nightly20261031012345']) {
        assert.equal(brokenVersionReason(name, brokenVersion, `${workingNode}${suffix}`), undefined)
        assert.equal(brokenVersionReason(name, workingVersion, `${brokenNode}${suffix}`), undefined)
        assert.equal(typeof brokenVersionReason(name, brokenVersion, `${brokenNode}${suffix}`), 'string')
      }
    })
  }

  it('keeps later nightly runtimes subject to their compatibility gates', () => {
    const nodeVersion = '26.0.0-nightly20261031012345'
    assert.equal(typeof brokenVersionReason('avsc', '5.0.0', nodeVersion), 'string')
    assert.equal(typeof brokenVersionReason('@grpc/grpc-js', '1.1.4', nodeVersion), 'string')
  })

  it('returns undefined outside every broken range and for unlisted modules', () => {
    assert.equal(brokenVersionReason('ai', '4.0.0', '26.2.0', broken), undefined)
    assert.equal(brokenVersionReason('mongodb', '4.3.19', '26.2.0', broken), undefined)
  })
})
