'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { describe, it, beforeEach, afterEach } = require('mocha')
const msgpack = require('@msgpack/msgpack')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

const { assertObjectContains } = require('../../../../../integration-tests/helpers')
require('../../setup/core')
const { AgentlessCiVisibilityEncoder } = require('../../../src/encode/agentless-ci-visibility')
const id = require('../../../src/id')

const cachedExecStub = sinon.stub().returns('')

const { expandGlobPattern, getJobIDFromDiagFile } = require('../../../src/plugins/util/ci')
const {
  CI_ENV_VARS,
  CI_NODE_LABELS,
  GIT_PULL_REQUEST_BASE_BRANCH,
  GIT_PULL_REQUEST_BASE_BRANCH_SHA,
  GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA,
  GIT_COMMIT_HEAD_SHA,
  PR_NUMBER,
} = require('../../../src/plugins/util/tags')

const freshConfig = () => {
  const loadConfig = proxyquire.noPreserveCache()
  const createConfig = loadConfig('../../../src/config', {})
  return createConfig()
}

const { getGitMetadata } = proxyquire('../../../src/plugins/util/git', {
  'node:child_process': { execFileSync: cachedExecStub },
  './git-cache': {
    cachedExec: cachedExecStub,
  },
})
const ciModule = proxyquire('../../../src/plugins/util/ci', {
  '../../config': freshConfig,
})
const { getCIMetadata } = ciModule
const userProvidedGit = proxyquire('../../../src/plugins/util/user-provided-git', {
  '../../config': freshConfig,
})
const { getTestEnvironmentMetadata, getTestLevelsMetadataTags } = proxyquire('../../../src/plugins/util/test', {
  './ci': ciModule,
  './git': {
    getGitMetadata,
  },
  './user-provided-git': userProvidedGit,
})

describe('Test Parallelization environment metadata', () => {
  let originalEnv, directory, metadataPath, cwdStub, readFileStub
  const planTags = {
    'test.parallelization.plan.provider.name': 'plan-provider_name',
    'test.parallelization.plan.pipeline.id': 'plan-pipeline_id',
    'test.parallelization.plan.pipeline.name': 'plan-pipeline_name',
    'test.parallelization.plan.pipeline.display_name': 'plan-pipeline_display_name',
    'test.parallelization.plan.pipeline.number': 'plan-pipeline_number',
    'test.parallelization.plan.pipeline.url': 'https://gitlab.com/plan/pipeline_url',
    'test.parallelization.plan.job.id': 'plan-job_id',
    'test.parallelization.plan.job.name': 'plan-job_name',
    'test.parallelization.plan.job.url': 'https://gitlab.com/plan/job_url',
    'test.parallelization.plan.stage.name': 'plan-stage_name',
    'test.parallelization.plan.custom': 'planner-defined-value',
  }

  beforeEach(() => {
    originalEnv = process.env
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ddtest-plan-metadata-'))
    process.env = {
      GITLAB_CI: 'true',
      CI_JOB_ID: 'run-job-789',
      CI_JOB_NAME: 'tests',
      CI_JOB_URL: 'https://gitlab.com/project/-/jobs/789',
      CI_PIPELINE_ID: 'run-pipeline-456',
      CI_PIPELINE_URL: 'https://gitlab.com/project/-/pipelines/456',
    }
    const planDirectory = path.join(directory, '.testoptimization')
    fs.mkdirSync(planDirectory)
    metadataPath = path.join(planDirectory, 'plan-metadata.json')
    fs.writeFileSync(metadataPath, JSON.stringify({ tags: planTags }))
    cwdStub = sinon.stub(process, 'cwd').returns(directory)
  })

  afterEach(() => {
    readFileStub?.restore()
    readFileStub = undefined
    cwdStub.restore()
    process.env = originalEnv
    fs.rmSync(directory, { recursive: true, force: true })
  })

  it('keeps the planning and execution jobs distinct on every test level without an HTTP cache', () => {
    process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
    const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
    const expectedPlanTags = {
      'test.parallelization.enabled': 'true',
      'test.parallelization.plan.provider.name': 'plan-provider_name',
      'test.parallelization.plan.pipeline.id': 'plan-pipeline_id',
      'test.parallelization.plan.pipeline.name': 'plan-pipeline_name',
      'test.parallelization.plan.pipeline.display_name': 'plan-pipeline_display_name',
      'test.parallelization.plan.pipeline.number': 'plan-pipeline_number',
      'test.parallelization.plan.pipeline.url': 'https://gitlab.com/plan/pipeline_url',
      'test.parallelization.plan.job.id': 'plan-job_id',
      'test.parallelization.plan.job.name': 'plan-job_name',
      'test.parallelization.plan.job.url': 'https://gitlab.com/plan/job_url',
      'test.parallelization.plan.stage.name': 'plan-stage_name',
      'test.parallelization.plan.custom': 'planner-defined-value',
    }
    assertObjectContains(metadata, {
      ...expectedPlanTags,
      'ci.job.id': 'run-job-789',
      'ci.job.name': 'tests',
      'ci.job.url': 'https://gitlab.com/project/-/jobs/789',
      'ci.pipeline.id': 'run-pipeline-456',
    })
    const testLevelsTags = getTestLevelsMetadataTags(metadata)
    assertObjectContains(testLevelsTags, expectedPlanTags)

    const encoder = new AgentlessCiVisibilityEncoder({ flush () {} }, { tags: {} })
    encoder.addMetadataTags({ test_levels: testLevelsTags })
    const eventTypes = ['test_session_end', 'test_module_end', 'test_suite_end', 'test']
    for (const type of eventTypes) {
      encoder.encode([{
        trace_id: id('1234abcd1234abcd'),
        span_id: id('1234abcd1234abcd'),
        parent_id: id('1234abcd1234abcd'),
        type,
        name: 'mocha.test',
        resource: 'example',
        service: 'example',
        error: 0,
        start: 0,
        duration: 1,
        meta: { ...metadata },
        metrics: {},
      }])
    }
    const payload = msgpack.decode(encoder.makePayload(), { useBigInt64: true })
    assert.deepStrictEqual(payload.events.map(({ type }) => type), eventTypes)
    for (const event of payload.events) {
      assertObjectContains({ ...payload.metadata.test_levels, ...event.content.meta }, {
        ...expectedPlanTags,
        'ci.job.id': 'run-job-789',
      })
    }
  })

  for (const enabled of [undefined, '', 'false', '0', 'invalid']) {
    it(`does not read the artifact when parallelization is ${String(enabled)}`, () => {
      if (enabled !== undefined) process.env._DD_TEST_PARALLELIZATION_ENABLED = enabled
      process.env._DD_TEST_PARALLELIZATION_METADATA_FILE = metadataPath
      readFileStub = sinon.stub(fs, 'readFileSync').callThrough()
      const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
      assert.deepStrictEqual(Object.keys(metadata).filter(key => key.startsWith('test.parallelization.')), [])
      sinon.assert.neverCalledWith(readFileStub, metadataPath)
    })
  }

  it('does not enable parallelization from the former public marker', () => {
    process.env.DD_TEST_PARALLELIZATION_ENABLED = 'true'
    const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
    assert.deepStrictEqual(Object.keys(metadata).filter(key => key.startsWith('test.parallelization.')), [])
  })

  for (const enabled of ['true', 'TRUE', '1']) {
    it(`supports ${enabled} when the file is missing`, () => {
      fs.unlinkSync(metadataPath)
      process.env._DD_TEST_PARALLELIZATION_ENABLED = enabled
      const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
      assert.deepStrictEqual(getTestLevelsMetadataTags(metadata), {
        'test.parallelization.enabled': 'true',
        'ci.job.id': 'run-job-789',
        'ci.job.name': 'tests',
        'ci.job.url': 'https://gitlab.com/project/-/jobs/789',
        'ci.pipeline.id': 'run-pipeline-456',
        'ci.pipeline.url': 'https://gitlab.com/project/-/pipelines/456',
        'ci.provider.name': 'gitlab',
      })
    })
  }

  for (const content of [
    '{invalid json', 'null', '[]', '{}', '{"tags":null}', '{"tags":[]}', '{"tags":"invalid"}',
    '{"tags":{"test.parallelization.plan.job.id":"plan-123","test.parallelization.plan.job.name":42}}',
    '{"ciTags":{"ci.job.id":"old-schema"}}',
  ]) {
    it(`keeps only the enabled tag for malformed metadata: ${content}`, () => {
      process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
      fs.writeFileSync(metadataPath, content)
      const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
      assert.deepStrictEqual(
        Object.fromEntries(Object.entries(metadata).filter(([key]) => key.startsWith('test.parallelization.'))),
        { 'test.parallelization.enabled': 'true' }
      )
      assert.strictEqual(metadata['ci.job.id'], 'run-job-789')
    })
  }

  it('keeps the enabled tag when the file cannot be read', () => {
    process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
    readFileStub = sinon.stub(fs, 'readFileSync').callThrough()
    readFileStub.withArgs(metadataPath).throws(Object.assign(new Error('access denied'), { code: 'EACCES' }))
    const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
    assert.strictEqual(metadata['test.parallelization.enabled'], 'true')
    assert.strictEqual(metadata['test.parallelization.plan.job.id'], undefined)
    assert.strictEqual(metadata['ci.job.id'], 'run-job-789')
  })

  for (const locator of ['TEST_OPTIMIZATION_MANIFEST_FILE', 'DD_TEST_OPTIMIZATION_MANIFEST_FILE']) {
    it(`finds the planning file through ${locator} from a different working directory`, () => {
      process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
      process.env[locator] = path.join(path.dirname(metadataPath), 'manifest.txt')
      cwdStub.returns(path.join(directory, 'test-worker'))
      const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
      assert.strictEqual(metadata['test.parallelization.plan.job.id'], 'plan-job_id')
    })
  }

  for (const locator of ['TEST_OPTIMIZATION_MANIFEST_FILE', 'DD_TEST_OPTIMIZATION_MANIFEST_FILE']) {
    it(`reads the explicit metadata file independently of a custom ${locator} and working directory`, () => {
      process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
      process.env._DD_TEST_PARALLELIZATION_METADATA_FILE = metadataPath
      process.env[locator] = path.join(directory, 'custom-cache', 'manifest.txt')
      cwdStub.returns(path.join(directory, 'test-worker'))
      const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
      assert.strictEqual(metadata['test.parallelization.plan.job.id'], 'plan-job_id')
      assert.strictEqual(metadata['ci.job.id'], 'run-job-789')
    })
  }

  it('uses the explicit metadata file instead of another plan beside a custom manifest', () => {
    process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
    process.env._DD_TEST_PARALLELIZATION_METADATA_FILE = metadataPath
    const otherPlan = path.join(directory, 'other-plan')
    fs.mkdirSync(otherPlan)
    fs.writeFileSync(path.join(otherPlan, 'plan-metadata.json'), JSON.stringify({
      tags: { 'test.parallelization.plan.job.id': 'wrong-plan' },
    }))
    process.env.TEST_OPTIMIZATION_MANIFEST_FILE = path.join(otherPlan, 'manifest.txt')
    const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
    assert.strictEqual(metadata['test.parallelization.plan.job.id'], 'plan-job_id')
  })

  for (const failure of ['missing', 'corrupt']) {
    it(`keeps only the enabled tag when the explicit file is ${failure}, despite another readable artifact`, () => {
      process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
      const explicitMetadata = path.join(directory, 'explicit-plan-metadata.json')
      process.env._DD_TEST_PARALLELIZATION_METADATA_FILE = explicitMetadata
      if (failure === 'corrupt') fs.writeFileSync(explicitMetadata, '{invalid json')
      const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
      assert.strictEqual(metadata['test.parallelization.enabled'], 'true')
      assert.strictEqual(metadata['test.parallelization.plan.job.id'], undefined)
      assert.strictEqual(metadata['ci.job.id'], 'run-job-789')
    })
  }

  for (const locator of ['TEST_OPTIMIZATION_MANIFEST_FILE', 'DD_TEST_OPTIMIZATION_MANIFEST_FILE']) {
    for (const runfilesSource of ['RUNFILES_DIR', 'RUNFILES_MANIFEST_FILE', 'TEST_SRCDIR']) {
      it(`resolves a Bazel runfile through ${runfilesSource} and ${locator}`, () => {
        process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
        const logicalManifest = 'workspace/.testoptimization/manifest.txt'
        const runfilesRoot = path.join(directory, 'runfiles with spaces')
        const artifactDirectory = path.join(runfilesRoot, 'workspace', '.testoptimization')
        fs.mkdirSync(artifactDirectory, { recursive: true })
        fs.writeFileSync(path.join(artifactDirectory, 'manifest.txt'), '1\n')
        fs.copyFileSync(metadataPath, path.join(artifactDirectory, 'plan-metadata.json'))
        process.env[locator] = logicalManifest
        if (runfilesSource === 'RUNFILES_MANIFEST_FILE') {
          const runfilesManifest = path.join(directory, 'RUNFILES_MANIFEST')
          fs.writeFileSync(runfilesManifest, [
            'malformed',
            ' unmatched-entry',
            'other-workspace/file.txt ignored',
            `${logicalManifest} `,
            `${logicalManifest} ${path.join(artifactDirectory, 'manifest.txt')}`,
            '',
          ].join('\n'))
          process.env.RUNFILES_MANIFEST_FILE = runfilesManifest
        } else {
          process.env[runfilesSource] = runfilesRoot
        }
        cwdStub.returns(path.join(directory, 'test-worker'))
        const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
        assert.strictEqual(metadata['test.parallelization.plan.job.id'], 'plan-job_id')
        assert.strictEqual(metadata['ci.job.id'], 'run-job-789')
      })
    }
  }

  it('falls back to TEST_SRCDIR when the runfiles manifest cannot be read', () => {
    process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
    const artifactDirectory = path.join(directory, 'workspace', '.testoptimization')
    fs.mkdirSync(artifactDirectory, { recursive: true })
    fs.writeFileSync(path.join(artifactDirectory, 'manifest.txt'), '1\n')
    fs.copyFileSync(metadataPath, path.join(artifactDirectory, 'plan-metadata.json'))
    const runfilesManifest = path.join(directory, 'RUNFILES_MANIFEST')
    fs.writeFileSync(runfilesManifest, '')
    process.env.TEST_OPTIMIZATION_MANIFEST_FILE = 'workspace/.testoptimization/manifest.txt'
    process.env.RUNFILES_DIR = path.join(directory, 'missing-runfiles')
    process.env.RUNFILES_MANIFEST_FILE = runfilesManifest
    process.env.TEST_SRCDIR = directory
    readFileStub = sinon.stub(fs, 'readFileSync').callThrough()
    readFileStub.withArgs(runfilesManifest).throws(Object.assign(new Error('access denied'), { code: 'EACCES' }))
    cwdStub.returns(path.join(directory, 'test-worker'))
    const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
    assert.strictEqual(metadata['test.parallelization.plan.job.id'], 'plan-job_id')
  })

  it('keeps only the enabled tag when a logical runfile cannot be resolved', () => {
    process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
    process.env.TEST_OPTIMIZATION_MANIFEST_FILE = 'missing-workspace/.testoptimization/manifest.txt'
    const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
    assert.strictEqual(metadata['test.parallelization.enabled'], 'true')
    assert.strictEqual(metadata['test.parallelization.plan.job.id'], undefined)
    assert.strictEqual(metadata['ci.job.id'], 'run-job-789')
  })

  it('prefers the explicit manifest location over an unrelated local artifact', () => {
    process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
    const otherPlan = path.join(directory, 'other-plan')
    fs.mkdirSync(otherPlan)
    fs.writeFileSync(path.join(otherPlan, 'plan-metadata.json'), JSON.stringify({
      tags: { 'test.parallelization.plan.job.id': 'other-plan' },
    }))
    process.env.TEST_OPTIMIZATION_MANIFEST_FILE = path.join(otherPlan, 'manifest.txt')
    const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
    assert.strictEqual(metadata['test.parallelization.plan.job.id'], 'other-plan')
  })

  it('omits empty and out-of-namespace tags, and ignores former metadata environment variables', () => {
    process.env._DD_TEST_PARALLELIZATION_ENABLED = 'true'
    process.env._DD_TEST_PARALLELIZATION_PLAN_JOB_ID = 'stale-plan'
    process.env.DD_TEST_PARALLELIZATION_PLAN_JOB_ID = 'stale-public-plan'
    fs.writeFileSync(metadataPath, JSON.stringify({
      tags: {
        'test.parallelization.plan.job.name': 'plan',
        'test.parallelization.plan.job.id': '',
        'test.parallelization.plan.': 'bare-prefix',
        'test.parallelization.plans.job.id': 'incorrect-prefix',
        'test.parallelization.enabled': 'false',
        'ci.job.id': 'must-not-override-worker',
        'ci.workspace_path': '/private/workspace',
        DD_API_KEY: 'must-not-be-a-tag',
      },
    }))
    const metadata = getTestEnvironmentMetadata('mocha', undefined, true)
    const parallelization = Object.fromEntries(
      Object.entries(metadata).filter(([key]) => key.startsWith('test.parallelization.'))
    )
    assert.deepStrictEqual(parallelization, {
      'test.parallelization.enabled': 'true',
      'test.parallelization.plan.job.name': 'plan',
    })
    assert.strictEqual(metadata['ci.job.id'], 'run-job-789')
    assert.strictEqual(metadata.DD_API_KEY, undefined)
    assert.strictEqual(metadata['ci.workspace_path'], undefined)
  })
})

describe('test environment data', () => {
  for (const userProvidedBase of [undefined, 'user-base']) {
    it(`prepares the effective PR diff base from ${userProvidedBase ? 'user metadata' : 'CI metadata'}`, () => {
      const getGitMetadata = sinon.stub().returns({})
      const { getTestEnvironmentMetadata } = proxyquire('../../../src/plugins/util/test', {
        './ci': {
          getCIMetadata: () => ({
            [GIT_COMMIT_HEAD_SHA]: 'head-sha',
            [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: 'ci-base',
          }),
        },
        './git': { getGitMetadata, getGitInformationDiscrepancy: () => ({}) },
        './user-provided-git': {
          getUserProviderGitMetadata: () => userProvidedBase
            ? { [GIT_PULL_REQUEST_BASE_BRANCH_SHA]: userProvidedBase }
            : {},
        },
      })

      getTestEnvironmentMetadata()

      sinon.assert.calledOnceWithMatch(getGitMetadata, {
        headCommitSha: 'head-sha',
        pullRequestBaseBranchSha: userProvidedBase || 'ci-base',
      })
    })
  }

  it('getTestEnvironmentMetadata can include service name', () => {
    const tags = getTestEnvironmentMetadata('jest', { service: 'service-name' })
    assertObjectContains(tags, { 'service.name': 'service-name' })
  })

  it('getCIMetadata returns an empty object if the CI is not supported', () => {
    process.env = {}
    assert.deepStrictEqual(getCIMetadata(), {})
  })

  const ciProviders = fs.readdirSync(path.join(__dirname, 'ci-env'))
  ciProviders.forEach(ciProvider => {
    const assertions = require(path.join(__dirname, 'ci-env', ciProvider))
    if (ciProvider === 'github.json') {
      // We grab the first assertion because we only need to test one
      const [env] = assertions[0]
      it('can read pull request data from GitHub Actions', () => {
        process.env = env
        process.env.GITHUB_BASE_REF = 'datadog:main'
        process.env.GITHUB_EVENT_PATH = path.join(__dirname, 'fixtures', 'github_event_payload.json')
        const {
          [GIT_PULL_REQUEST_BASE_BRANCH]: pullRequestBaseBranch,
          [GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]: pullRequestBaseBranchHeadSha,
          [GIT_COMMIT_HEAD_SHA]: headCommitSha,
        } = getTestEnvironmentMetadata()

        assert.deepStrictEqual({
          pullRequestBaseBranch,
          pullRequestBaseBranchHeadSha,
          headCommitSha,
        }, {
          pullRequestBaseBranch: 'datadog:main',
          pullRequestBaseBranchHeadSha: '52e0974c74d41160a03d59ddc73bb9f5adab054b',
          headCommitSha: 'df289512a51123083a8e6931dd6f57bb3883d4c4',
        })
      })
      it('does not crash if GITHUB_EVENT_PATH is not a valid JSON file', () => {
        process.env = env
        process.env.GITHUB_BASE_REF = 'datadog:main'
        process.env.GITHUB_EVENT_PATH = path.join(__dirname, 'fixtures', 'github_event_payload_malformed.json')
        const {
          [GIT_PULL_REQUEST_BASE_BRANCH]: pullRequestBaseBranch,
          [GIT_PULL_REQUEST_BASE_BRANCH_HEAD_SHA]: pullRequestBaseBranchHeadSha,
          [GIT_COMMIT_HEAD_SHA]: headCommitSha,
        } = getTestEnvironmentMetadata()

        assert.strictEqual(pullRequestBaseBranch, 'datadog:main')
        assert.strictEqual(pullRequestBaseBranchHeadSha, undefined)
        assert.strictEqual(headCommitSha, undefined)
      })
    }

    assertions.forEach(([env, expectedSpanTags], index) => {
      it(`reads env info for spec ${index} from ${ciProvider}`, () => {
        process.env = env
        const { TESTING_TEST_OPTIMIZATION_TEST_CASE_NAME: testCaseName } = env
        const { [CI_ENV_VARS]: envVars, [CI_NODE_LABELS]: nodeLabels, ...restOfTags } = getTestEnvironmentMetadata()
        const {
          [CI_ENV_VARS]: expectedEnvVars,
          [CI_NODE_LABELS]: expectedNodeLabels,
          ...restOfExpectedTags
        } = expectedSpanTags

        const msg = testCaseName ?? `${testCaseName} Failed`

        assertObjectContains(restOfTags, restOfExpectedTags, msg)
        // `CI_ENV_VARS` key contains a dictionary
        if (envVars && expectedEnvVars) {
          assert.deepStrictEqual(JSON.parse(envVars), JSON.parse(expectedEnvVars), msg)
        }
        // `CI_NODE_LABELS` key contains an array
        if (nodeLabels && expectedNodeLabels) {
          assertObjectContains(JSON.parse(nodeLabels).sort(), JSON.parse(expectedNodeLabels).sort(), msg)
        }
      })
    })
  })

  it('does not set pr.number on Buildkite when BUILDKITE_PULL_REQUEST is the literal string false', () => {
    process.env = {
      BUILDKITE: 'true',
      BUILDKITE_BUILD_ID: 'buildkite-pipeline-id',
      BUILDKITE_JOB_ID: 'buildkite-job-id',
      BUILDKITE_PIPELINE_SLUG: 'buildkite-pipeline-name',
      BUILDKITE_BUILD_NUMBER: 'buildkite-pipeline-number',
      BUILDKITE_BUILD_URL: 'https://buildkite-build-url.com',
      BUILDKITE_BRANCH: 'gh-readonly-queue/main/pr-1234-abcdef0123456789abcdef0123456789abcdef01',
      BUILDKITE_COMMIT: 'b9f0fb3fdbb94c9d24b2c75b49663122a529e123',
      BUILDKITE_REPO: 'http://hostname.com/repo.git',
      BUILDKITE_PULL_REQUEST: 'false',
      BUILDKITE_PULL_REQUEST_BASE_BRANCH: 'main',
    }

    const tags = getCIMetadata()

    assert.strictEqual(tags[PR_NUMBER], undefined)
    assert.strictEqual(tags[GIT_PULL_REQUEST_BASE_BRANCH], undefined)
  })
})

describe('expandGlobPattern', () => {
  // Base path used by all cases — forward-slash throughout to match the posix
  // convention that ci.js commits to after the path.sep normalization.
  const FIXTURES = path.join(__dirname, 'fixtures').replaceAll(path.sep, '/')

  it('passes through a literal path without magic chars unchanged', () => {
    const literal = `${FIXTURES}/runner/_diag`
    assert.deepStrictEqual(expandGlobPattern(literal), [literal])
  })

  it('expands a single-* segment to matching directories', () => {
    // fixtures/runner/actions-runner/cached/*/_diag
    // The only match is 2.334.0/_diag
    const pattern = `${FIXTURES}/runner/actions-runner/cached/*/_diag`
    assert.deepStrictEqual(
      expandGlobPattern(pattern),
      [`${FIXTURES}/runner/actions-runner/cached/2.334.0/_diag`]
    )
  })

  it('expands two consecutive * segments (nested cached/<version>/_diag layout)', () => {
    // fixtures/runner/actions-runner/*/*/_diag resolves through cached/2.334.0
    const pattern = `${FIXTURES}/runner/actions-runner/*/*/_diag`
    assert.deepStrictEqual(
      expandGlobPattern(pattern),
      [`${FIXTURES}/runner/actions-runner/cached/2.334.0/_diag`]
    )
  })

  it('expands env-derived runnerRoot/*/_diag (legacy flat layout)', () => {
    // runner_legacy has _diag directly under actions-runner/ — no cached/<version> wrapper.
    // Covers the root-level single-* candidate that getGithubDiagnosticDirsFromEnv emits.
    // * matches every direct child (actions-runner and work), so both appear; existence
    // of the final _diag segment is checked later by the caller, not here.
    const pattern = `${FIXTURES}/runner_legacy/*/_diag`
    assert.deepStrictEqual(
      expandGlobPattern(pattern),
      [
        `${FIXTURES}/runner_legacy/actions-runner/_diag`,
        `${FIXTURES}/runner_legacy/work/_diag`,
      ]
    )
  })

  it('returns an empty array when the directory before the wildcard does not exist', () => {
    const pattern = `${FIXTURES}/nonexistent/*/_diag`
    assert.deepStrictEqual(expandGlobPattern(pattern), [])
  })

  it('does not expand ** as a recursive glob — only matches a single path segment', () => {
    // ** is not a recursive wildcard here: it is treated as a single-segment
    // pattern (same as *), so it cannot reach actions-runner/cached/2.334.0/_diag
    // (which is multiple levels deep). This guards against a future caller adding
    // a ** pattern expecting recursive expansion that silently no-ops.
    const pattern = `${FIXTURES}/runner/**/_diag`
    const results = expandGlobPattern(pattern)
    assert.ok(
      !results.includes(`${FIXTURES}/runner/actions-runner/cached/2.334.0/_diag`),
      '** must not traverse multiple path segments like a recursive glob'
    )
  })
})

describe('test getJobIDFromDiagFile function', () => {
  const TEST_HOME = path.join(__dirname, 'fixtures')

  let originalRunnerTemp

  beforeEach(() => { originalRunnerTemp = process.env.RUNNER_TEMP })
  afterEach(() => {
    if (originalRunnerTemp == null) {
      delete process.env.RUNNER_TEMP
    } else {
      process.env.RUNNER_TEMP = originalRunnerTemp
    }
  })

  const runnerTempPaths = [
    { runnerTemp: path.join(TEST_HOME, '/runner/work/_temp'), expected: '9876543210' },
    // Flat layout: older self-hosted runners place _diag directly under actions-runner/
    // with no cached/<version>/ wrapper. Exercises the actions-runner/_diag candidate.
    { runnerTemp: path.join(TEST_HOME, '/runner_legacy/work/_temp'), expected: '9876543210' },
    { runnerTemp: null, expected: null },
    { runnerTemp: undefined, expected: null },
    { runnerTemp: path.join(TEST_HOME, Math.random().toString(36).slice(2, 10)), expected: null },
    { runnerTemp: path.join(TEST_HOME, '/runner_empty/work/_temp'), expected: null },
  ]

  for (const { runnerTemp, expected } of runnerTempPaths) {
    it(`returns ${expected} for runnerTemp: ${runnerTemp}`, () => {
      if (runnerTemp == null) {
        delete process.env.RUNNER_TEMP
      } else {
        process.env.RUNNER_TEMP = runnerTemp
      }
      assert.strictEqual(getJobIDFromDiagFile(), expected)
    })
  }
})

describe('getJobIDFromDiagFile Windows branch', () => {
  // ci.js destructs fs at require-time so sinon cannot reach those bindings after the fact.
  // proxyquire injects the stubs before the module loads, so they become the local variables.
  const readdirSyncStub = sinon.stub()
  const existsSyncStub = sinon.stub()
  const openSyncStub = sinon.stub()
  const readSyncStub = sinon.stub()
  const closeSyncStub = sinon.stub()

  const { getJobIDFromDiagFile: getJobIDFromDiagFileWin } = proxyquire('../../../src/plugins/util/ci', {
    fs: {
      readdirSync: readdirSyncStub,
      existsSync: existsSyncStub,
      openSync: openSyncStub,
      readSync: readSyncStub,
      closeSync: closeSyncStub,
    },
  })

  let platformDescriptor
  const mockFiles = new Map()
  let nextFd = 100
  const openStreams = new Map()

  function stubLogFile (filePath, content) {
    mockFiles.set(filePath, Buffer.from(content, 'utf8'))
  }

  beforeEach(() => {
    platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    existsSyncStub.returns(false)
    readdirSyncStub.throws(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    openSyncStub.callsFake((filePath) => {
      const data = mockFiles.get(filePath)
      if (!data) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      const fd = nextFd++
      openStreams.set(fd, { data, offset: 0 })
      return fd
    })
    readSyncStub.callsFake((fd, buffer, offset, length) => {
      const state = openStreams.get(fd)
      if (!state || state.offset >= state.data.length) return 0
      const bytesToCopy = Math.min(length, state.data.length - state.offset)
      state.data.copy(buffer, offset, state.offset, state.offset + bytesToCopy)
      state.offset += bytesToCopy
      return bytesToCopy
    })
    closeSyncStub.callsFake((fd) => {
      openStreams.delete(fd)
    })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', platformDescriptor)
    delete process.env.RUNNER_TEMP
    mockFiles.clear()
    openStreams.clear()
    readdirSyncStub.reset()
    existsSyncStub.reset()
    openSyncStub.reset()
    readSyncStub.reset()
    closeSyncStub.reset()
  })

  const LOG_CONTENT = '"job": {\n"v": 9876543210\n}'

  it('finds job ID via nested layout C:/actions-runner/cached/<version>/_diag (mirrors runner fixture)', () => {
    process.env.RUNNER_TEMP = 'C:/runner/work/_temp'
    existsSyncStub.withArgs('C:/runner/work/_temp').returns(true)
    // expandGlobPattern walks C:/actions-runner/*/*/_diag segment by segment
    readdirSyncStub.withArgs('C:/actions-runner').returns(['cached'])
    readdirSyncStub.withArgs('C:/actions-runner/cached').returns(['2.334.0'])
    readdirSyncStub.withArgs('C:/actions-runner/cached/2.334.0/_diag', sinon.match.object).returns([
      { isFile: () => true, name: 'Worker_20240115-102345-12345.log' },
    ])
    stubLogFile('C:/actions-runner/cached/2.334.0/_diag/Worker_20240115-102345-12345.log', LOG_CONTENT)

    assert.strictEqual(getJobIDFromDiagFileWin(), '9876543210')
  })

  it('finds job ID via flat layout C:/actions-runner/_diag (mirrors runner_legacy fixture)', () => {
    process.env.RUNNER_TEMP = 'C:/runner_legacy/work/_temp'
    existsSyncStub.withArgs('C:/runner_legacy/work/_temp').returns(true)
    // No nested dirs — patterns yield nothing; the well-known literal succeeds directly.
    readdirSyncStub.withArgs('C:/actions-runner/_diag', sinon.match.object).returns([
      { isFile: () => true, name: 'Worker_legacy.log' },
    ])
    stubLogFile('C:/actions-runner/_diag/Worker_legacy.log', LOG_CONTENT)

    assert.strictEqual(getJobIDFromDiagFileWin(), '9876543210')
  })

  it('returns null when Worker log contains no job ID (mirrors runner_empty fixture)', () => {
    process.env.RUNNER_TEMP = 'C:/runner_empty/work/_temp'
    existsSyncStub.withArgs('C:/runner_empty/work/_temp').returns(true)
    readdirSyncStub.withArgs('C:/actions-runner/_diag', sinon.match.object).returns([
      { isFile: () => true, name: 'Worker_empty.log' },
    ])
    stubLogFile('C:/actions-runner/_diag/Worker_empty.log', '')

    assert.strictEqual(getJobIDFromDiagFileWin(), null)
  })

  it('streams large Worker logs and stops reading after finding the job ID', () => {
    process.env.RUNNER_TEMP = 'C:/runner_large/work/_temp'
    existsSyncStub.withArgs('C:/runner_large/work/_temp').returns(true)
    readdirSyncStub.withArgs('C:/actions-runner/_diag', sinon.match.object).returns([
      { isFile: () => true, name: 'Worker_large.log' },
    ])
    stubLogFile('C:/actions-runner/_diag/Worker_large.log', LOG_CONTENT + 'x'.repeat(256 * 1024))

    assert.strictEqual(getJobIDFromDiagFileWin(), '9876543210')
    sinon.assert.calledOnce(readSyncStub)
    sinon.assert.calledOnce(closeSyncStub)
  })

  it('matches job ID spanning the 64 KB chunk boundary', () => {
    process.env.RUNNER_TEMP = 'C:/runner_boundary/work/_temp'
    existsSyncStub.withArgs('C:/runner_boundary/work/_temp').returns(true)
    readdirSyncStub.withArgs('C:/actions-runner/_diag', sinon.match.object).returns([
      { isFile: () => true, name: 'Worker_boundary.log' },
    ])
    const prefix = 'a'.repeat(64 * 1024 - 10)
    stubLogFile('C:/actions-runner/_diag/Worker_boundary.log', `${prefix}${LOG_CONTENT}`)

    assert.strictEqual(getJobIDFromDiagFileWin(), '9876543210')
    sinon.assert.calledTwice(readSyncStub)
    sinon.assert.calledOnce(closeSyncStub)
  })

  it('waits for remaining digits when a job ID value straddles the 64 KB chunk boundary', () => {
    process.env.RUNNER_TEMP = 'C:/runner_digits_boundary/work/_temp'
    existsSyncStub.withArgs('C:/runner_digits_boundary/work/_temp').returns(true)
    readdirSyncStub.withArgs('C:/actions-runner/_diag', sinon.match.object).returns([
      { isFile: () => true, name: 'Worker_digits_boundary.log' },
    ])
    const markerBeforeDigits = '"job": {\n"v": 98765'
    const prefix = 'a'.repeat(64 * 1024 - markerBeforeDigits.length)
    stubLogFile(
      'C:/actions-runner/_diag/Worker_digits_boundary.log',
      `${prefix}${markerBeforeDigits}43210\n}`
    )

    assert.strictEqual(getJobIDFromDiagFileWin(), '9876543210')
    sinon.assert.calledTwice(readSyncStub)
    sinon.assert.calledOnce(closeSyncStub)
  })

  it('matches digits straddling the 64 KB chunk boundary even when "job": { precedes the overlap window', () => {
    process.env.RUNNER_TEMP = 'C:/runner_wide_boundary/work/_temp'
    existsSyncStub.withArgs('C:/runner_wide_boundary/work/_temp').returns(true)
    readdirSyncStub.withArgs('C:/actions-runner/_diag', sinon.match.object).returns([
      { isFile: () => true, name: 'Worker_wide_boundary.log' },
    ])
    const jobSectionBeforeDigits = `"job": {${' '.repeat(5 * 1024)}"v": 98765`
    const prefix = 'a'.repeat(64 * 1024 - jobSectionBeforeDigits.length)
    stubLogFile(
      'C:/actions-runner/_diag/Worker_wide_boundary.log',
      `${prefix}${jobSectionBeforeDigits}43210.0}`
    )

    assert.strictEqual(getJobIDFromDiagFileWin(), '9876543210')
    sinon.assert.calledTwice(readSyncStub)
    sinon.assert.calledOnce(closeSyncStub)
  })

  it('returns the matched job ID when digits end right at EOF on a 64 KB boundary', () => {
    process.env.RUNNER_TEMP = 'C:/runner_eof_boundary/work/_temp'
    existsSyncStub.withArgs('C:/runner_eof_boundary/work/_temp').returns(true)
    readdirSyncStub.withArgs('C:/actions-runner/_diag', sinon.match.object).returns([
      { isFile: () => true, name: 'Worker_eof_boundary.log' },
    ])
    const jobSection = '"job": {\n"v": 98765'
    const prefix = 'a'.repeat(64 * 1024 - jobSection.length)
    stubLogFile('C:/actions-runner/_diag/Worker_eof_boundary.log', `${prefix}${jobSection}`)

    assert.strictEqual(getJobIDFromDiagFileWin(), '98765')
    sinon.assert.calledTwice(readSyncStub)
    sinon.assert.calledOnce(closeSyncStub)
  })

  it('preserves a job section larger than 4 KB when the first digit begins in the next chunk', () => {
    process.env.RUNNER_TEMP = 'C:/runner_large_section/work/_temp'
    existsSyncStub.withArgs('C:/runner_large_section/work/_temp').returns(true)
    readdirSyncStub.withArgs('C:/actions-runner/_diag', sinon.match.object).returns([
      { isFile: () => true, name: 'Worker_large_section.log' },
    ])
    const jobSectionBeforeDigits = `"job": {\n"details": "${'x'.repeat(5 * 1024)}",\n"v": `
    const prefix = 'a'.repeat(64 * 1024 - jobSectionBeforeDigits.length)
    stubLogFile(
      'C:/actions-runner/_diag/Worker_large_section.log',
      `${prefix}${jobSectionBeforeDigits}9876543210\n}`
    )

    assert.strictEqual(getJobIDFromDiagFileWin(), '9876543210')
    sinon.assert.calledTwice(readSyncStub)
    sinon.assert.calledOnce(closeSyncStub)
  })

  it('preserves job section state across multiple 64 KB chunks and ignores earlier "v" fields', () => {
    process.env.RUNNER_TEMP = 'C:/runner_multi_chunk/work/_temp'
    existsSyncStub.withArgs('C:/runner_multi_chunk/work/_temp').returns(true)
    readdirSyncStub.withArgs('C:/actions-runner/_diag', sinon.match.object).returns([
      { isFile: () => true, name: 'Worker_multi_chunk.log' },
    ])
    stubLogFile(
      'C:/actions-runner/_diag/Worker_multi_chunk.log',
      `"v": 111111\n"job": {\n"payload": "${'x'.repeat(70 * 1024)}",\n"v": 9876543210\n}`
    )

    assert.strictEqual(getJobIDFromDiagFileWin(), '9876543210')
    sinon.assert.calledTwice(readSyncStub)
    sinon.assert.calledOnce(closeSyncStub)
  })

  for (const [label, chunk1Tail, chunk2Head] of [
    ['split "job": opener token', '"jo', 'b": {"v": 9876543210}'],
    ['split "job": whitespace before brace', '"job":   ', '   {"v": 9876543210}'],
    ['split "v" key token', '"job": {"v', '": 9876543210}'],
    ['split "v" whitespace before colon', '"job": {"v"   ', '   : 9876543210}'],
  ]) {
    it(`handles chunk boundary for ${label}`, () => {
      process.env.RUNNER_TEMP = 'C:/runner_split_token/work/_temp'
      existsSyncStub.withArgs('C:/runner_split_token/work/_temp').returns(true)
      readdirSyncStub.withArgs('C:/actions-runner/_diag', sinon.match.object).returns([
        { isFile: () => true, name: 'Worker_split_token.log' },
      ])
      const prefix = 'a'.repeat(64 * 1024 - chunk1Tail.length)
      stubLogFile('C:/actions-runner/_diag/Worker_split_token.log', `${prefix}${chunk1Tail}${chunk2Head}`)

      assert.strictEqual(getJobIDFromDiagFileWin(), '9876543210')
      sinon.assert.calledTwice(readSyncStub)
      sinon.assert.calledOnce(closeSyncStub)
    })
  }

  it('skips unreadable Worker log files without throwing and continues to the next log', () => {
    process.env.RUNNER_TEMP = 'C:/runner_eacces/work/_temp'
    existsSyncStub.withArgs('C:/runner_eacces/work/_temp').returns(true)
    readdirSyncStub.withArgs('C:/actions-runner/_diag', sinon.match.object).returns([
      { isFile: () => true, name: 'Worker_locked.log' },
      { isFile: () => true, name: 'Worker_readable.log' },
    ])
    openSyncStub.withArgs('C:/actions-runner/_diag/Worker_locked.log', 'r').throws(
      Object.assign(new Error('EACCES'), { code: 'EACCES' })
    )
    stubLogFile('C:/actions-runner/_diag/Worker_readable.log', LOG_CONTENT)

    assert.strictEqual(getJobIDFromDiagFileWin(), '9876543210')
  })

  it('stops expanding fallback diagnostic directories once Worker logs are found', () => {
    const runnerTemp = 'C:/custom/work/_temp'
    const runnerRoot = path.resolve(runnerTemp, '..', '..').replaceAll(path.sep, '/')
    const expectedDiagDir = path.posix.join(runnerRoot, 'actions-runner', '_diag')
    process.env.RUNNER_TEMP = runnerTemp
    existsSyncStub.withArgs(runnerTemp).returns(true)
    readdirSyncStub.withArgs(expectedDiagDir, sinon.match.object).returns([
      { isFile: () => true, name: 'Worker_found.log' },
    ])
    stubLogFile(`${expectedDiagDir}/Worker_found.log`, LOG_CONTENT)

    assert.strictEqual(getJobIDFromDiagFileWin(), '9876543210')
    sinon.assert.neverCalledWith(readdirSyncStub, 'C:/actions-runner')
  })
})

describe('getCIMetadata skipFilesystemReads option', () => {
  it('skips Worker log and GITHUB_EVENT_PATH reads in GitHub Actions while still honoring JOB_CHECK_RUN_ID', () => {
    const openSyncStub = sinon.stub()
    const readFileSyncStub = sinon.stub()
    const existsSyncStub = sinon.stub()
    const baseEnv = {
      GITHUB_ACTIONS: 'true',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'DataDog/dd-trace-js',
      GITHUB_RUN_ID: '1234',
      GITHUB_RUN_NUMBER: '5',
      GITHUB_WORKFLOW: 'CI',
      GITHUB_SHA: 'a'.repeat(40),
      GITHUB_JOB: 'unit-tests',
      GITHUB_WORKSPACE: '/workspace',
      GITHUB_BASE_REF: 'main',
      GITHUB_EVENT_PATH: '/workspace/event.json',
      RUNNER_TEMP: '/runner/_work/_temp',
    }
    let env = { ...baseEnv }
    const { getCIMetadata: getCIMetadataStubbed } = proxyquire('../../../src/plugins/util/ci', {
      fs: {
        existsSync: existsSyncStub,
        openSync: openSyncStub,
        readFileSync: readFileSyncStub,
      },
      '../../config/helper': {
        getEnvironmentVariables: () => env,
        getEnvironmentVariable: name => env[name],
      },
    })

    const withoutEnvJobId = getCIMetadataStubbed({ skipFilesystemReads: true })
    sinon.assert.notCalled(existsSyncStub)
    sinon.assert.notCalled(openSyncStub)
    sinon.assert.notCalled(readFileSyncStub)
    assert.strictEqual(withoutEnvJobId['ci.job.id'], 'unit-tests')
    assert.strictEqual(
      withoutEnvJobId['ci.job.url'],
      `https://github.com/DataDog/dd-trace-js/commit/${'a'.repeat(40)}/checks`
    )
    assert.strictEqual(withoutEnvJobId['git.pull_request.base_branch'], 'main')
    assert.strictEqual(withoutEnvJobId['git.commit.head.sha'], undefined)

    env = { ...baseEnv, JOB_CHECK_RUN_ID: '555666' }
    const withEnvJobId = getCIMetadataStubbed({ skipFilesystemReads: true })
    sinon.assert.notCalled(existsSyncStub)
    sinon.assert.notCalled(openSyncStub)
    sinon.assert.notCalled(readFileSyncStub)
    assert.strictEqual(withEnvJobId['ci.job.id'], '555666')
    assert.strictEqual(
      withEnvJobId['ci.job.url'],
      'https://github.com/DataDog/dd-trace-js/actions/runs/1234/job/555666'
    )
  })
})

describe('Git ref normalization', () => {
  for (const [ref, expected] of [
    [undefined, undefined],
    ['', ''],
    ['release-v2', 'release-v2'],
    ['refs/tags/release-v2', 'release-v2'],
    ['origin/refs/tags/release-v2', 'release-v2'],
    ['tags/release-v2', 'release-v2'],
    ['origin/tags/release-v2', 'release-v2'],
    ['refs/heads/feature', 'feature'],
    ['origin/feature', 'feature'],
    ['origin/refs/heads/feature', 'feature'],
  ]) {
    it(`normalizes the complete ref prefix: ${ref}`, () => {
      assert.strictEqual(ciModule.normalizeRef(ref), expected)
    })
  }
})

describe('Git metadata precedence', () => {
  for (const source of ['git', 'provider', 'override', 'partial', 'sha-only', 'sha-only-legacy']) {
    it(`selects ${source} metadata consistently and preserves CI and PR data`, () => {
      const keys = [
        'git.commit.sha', 'git.repository_url', 'git.branch', 'git.tag', 'git.commit.message',
        'git.commit.author.name', 'git.commit.author.email', 'git.commit.author.date',
        'git.commit.committer.name', 'git.commit.committer.email', 'git.commit.committer.date',
      ]
      const local = Object.fromEntries(keys.map(key => [key, 'local-' + key]))
      local['git.commit.sha'] = 'a'.repeat(40)
      local['git.repository_url'] = 'https://example.com/local.git'
      const provider = Object.fromEntries(keys.map(key => [key, 'provider-' + key]))
      provider['git.commit.sha'] = 'b'.repeat(40)
      provider['git.repository_url'] = 'https://example.com/provider.git'
      provider['ci.job.name'] = 'tests'
      provider['git.commit.head.sha'] = 'pr-head'
      const overrides = source === 'override' ? Object.fromEntries(keys.map(key => [key, 'user-' + key])) : {}
      if (source === 'override') {
        overrides['git.commit.sha'] = 'c'.repeat(40)
        overrides['git.repository_url'] = 'https://example.com/user.git'
      }
      if (source.startsWith('sha-only')) overrides['git.commit.sha'] = 'c'.repeat(40)
      const git = source === 'provider' ? {} : source === 'partial' ? { 'git.commit.sha': 'a'.repeat(40) } : local
      const { getTestEnvironmentMetadata } = proxyquire('../../../src/plugins/util/test', {
        './ci': { getCIMetadata: () => provider },
        './git': { getGitMetadata: () => git, getGitInformationDiscrepancy: () => ({}) },
        './user-provided-git': { getUserProviderGitMetadata: () => overrides },
      })
      const originalHasOwn = Object.hasOwn
      let tags
      try {
        if (source === 'sha-only-legacy') Object.hasOwn = undefined
        tags = getTestEnvironmentMetadata('mocha')
      } finally {
        Object.hasOwn = originalHasOwn
      }
      for (const key of keys) {
        const commitFieldCleared = source.startsWith('sha-only') &&
          (key === 'git.tag' || (key.startsWith('git.commit.') && key !== 'git.commit.sha'))
        const expected = commitFieldCleared
          ? undefined
          : overrides[key] || (source === 'provider' ? provider[key] : git[key])
        assert.strictEqual(tags[key], expected, key)
      }
      assert.strictEqual(tags['ci.job.name'], 'tests')
      assert.strictEqual(tags['git.commit.head.sha'], 'pr-head')
    })
  }
})
