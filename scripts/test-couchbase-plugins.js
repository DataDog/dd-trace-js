'use strict'

const { spawnSync } = require('node:child_process')

const { getInstrumentation } = require('../packages/dd-trace/test/setup/helpers/load-inst')
const { resolvePluginVersions } = require('../packages/dd-trace/test/plugins/versions')

const { versionList } = resolvePluginVersions({ name: 'couchbase', declarations: getInstrumentation('couchbase') })
const versions = new Set(versionList.map(({ versionKey }) => require(`../versions/couchbase@${versionKey}`).version()))

if (versions.size === 0) throw new Error('No Couchbase SDK versions selected')

// Different Couchbase prebuilds can share native symbols when loaded into one process.
// Select the SDK when the suites are registered so test names cannot affect isolation.
for (const version of versions) {
  const result = spawnSync(process.execPath, [process.env.npm_execpath, 'run', 'test:plugins'], {
    env: {
      ...process.env,
      PLUGINS: 'couchbase',
      COUCHBASE_TEST_VERSION: version,
      MOCHA_JUNIT_REPORT_SUFFIX: `couchbase-${version}`,
    },
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exitCode = result.status ?? 1
}
