'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const msgpack = require('@msgpack/msgpack')
const dc = require('dc-polyfill')
const proxyquire = require('proxyquire')
const sinon = require('sinon')

require('../../setup/core')
const id = require('../../../src/id')
const { getTestImpact } = require('../../../src/ci-visibility/test-source')
const { AgentlessCiVisibilityEncoder } = require('../../../src/encode/agentless-ci-visibility')
const gitUtils = require('../../../src/plugins/util/git')
const { removeInvalidMetadata } = require('../../../src/plugins/util/test')

const providerSha = 'a'.repeat(40)
const sourceSha = 'b'.repeat(40)

/**
 * @typedef {object} EncodedTestPayload
 * @property {{type: string, content: {meta: Record<string, string>}}[]} events
 * @property {{test_levels: Record<string, string | number>}} metadata
 */

/** @param {Record<string, string>} env */
function ciFor (env) {
  return proxyquire('../../../src/plugins/util/ci', {
    '../../config/helper': { getEnvironmentVariables: () => env },
  })
}

describe('provider PR merge identity', () => {
  /** @type {[string, Record<string, string>, boolean][]} */
  const cases = [
    ['GitHub PR merge ref', {
      GITHUB_ACTIONS: 'true',
      GITHUB_SHA: providerSha,
      GITHUB_REF: 'refs/pull/123/merge',
      GITHUB_EVENT_NAME: 'pull_request',
    }, true],
    ['GitHub PR review merge ref', {
      GITHUB_ACTIONS: 'true',
      GITHUB_SHA: providerSha,
      GITHUB_REF: 'refs/pull/123/merge',
      GITHUB_EVENT_NAME: 'pull_request_review',
    }, true],
    ['GitHub push', {
      GITHUB_ACTIONS: 'true',
      GITHUB_SHA: providerSha,
      GITHUB_REF: 'refs/heads/main',
      GITHUB_EVENT_NAME: 'push',
    }, false],
    ['GitHub pull_request_target', {
      GITHUB_ACTIONS: 'true',
      GITHUB_SHA: providerSha,
      GITHUB_REF: 'refs/heads/main',
      GITHUB_EVENT_NAME: 'pull_request_target',
      GITHUB_BASE_REF: 'main',
    }, false],
    ['GitHub PR head ref', {
      GITHUB_ACTIONS: 'true',
      GITHUB_SHA: providerSha,
      GITHUB_REF: 'refs/pull/123/head',
      GITHUB_EVENT_NAME: 'pull_request',
    }, false],
    ['GitHub malformed SHA', {
      GITHUB_ACTIONS: 'true',
      GITHUB_SHA: 'invalid',
      GITHUB_REF: 'refs/pull/123/merge',
      GITHUB_EVENT_NAME: 'pull_request',
    }, false],
    ['GitLab merged results', {
      GITLAB_CI: 'true',
      CI_COMMIT_SHA: providerSha,
      CI_MERGE_REQUEST_IID: '123',
      CI_MERGE_REQUEST_EVENT_TYPE: 'merged_result',
    }, true],
    ['GitLab merge train', {
      GITLAB_CI: 'true',
      CI_COMMIT_SHA: providerSha,
      CI_MERGE_REQUEST_IID: '123',
      CI_MERGE_REQUEST_EVENT_TYPE: 'merge_train',
    }, true],
    ['GitLab detached MR', {
      GITLAB_CI: 'true',
      CI_COMMIT_SHA: providerSha,
      CI_MERGE_REQUEST_IID: '123',
      CI_MERGE_REQUEST_EVENT_TYPE: 'detached',
    }, false],
    ['GitLab branch pipeline', { GITLAB_CI: 'true', CI_COMMIT_SHA: providerSha }, false],
    ['Azure PR merge', {
      TF_BUILD: 'true',
      BUILD_SOURCEVERSION: providerSha,
      BUILD_SOURCEBRANCH: 'refs/pull/123/merge',
      BUILD_REASON: 'PullRequest',
      SYSTEM_PULLREQUEST_SOURCECOMMITID: sourceSha,
    }, true],
    ['Azure branch build', {
      TF_BUILD: 'true',
      BUILD_SOURCEVERSION: providerSha,
      BUILD_SOURCEBRANCH: 'refs/heads/main',
      BUILD_REASON: 'IndividualCI',
    }, false],
    ['Azure PR without merge evidence', {
      TF_BUILD: 'true',
      BUILD_SOURCEVERSION: providerSha,
      BUILD_SOURCEBRANCH: 'refs/heads/feature',
      BUILD_REASON: 'PullRequest',
    }, false],
    ['Travis PR merge', {
      TRAVIS: 'true',
      TRAVIS_COMMIT: providerSha,
      TRAVIS_PULL_REQUEST_SHA: sourceSha,
      TRAVIS_EVENT_TYPE: 'pull_request',
      TRAVIS_PULL_REQUEST: '123',
    }, true],
    ['Travis push', {
      TRAVIS: 'true',
      TRAVIS_COMMIT: providerSha,
      TRAVIS_EVENT_TYPE: 'push',
      TRAVIS_PULL_REQUEST: 'false',
    }, false],
    ['Travis API build with PR context', {
      TRAVIS: 'true',
      TRAVIS_COMMIT: providerSha,
      TRAVIS_EVENT_TYPE: 'api',
      TRAVIS_PULL_REQUEST: '123',
    }, false],
    ['AppVeyor PR merge', {
      APPVEYOR: 'true',
      APPVEYOR_REPO_PROVIDER: 'github',
      APPVEYOR_REPO_COMMIT: providerSha,
      APPVEYOR_PULL_REQUEST_HEAD_COMMIT: sourceSha,
      APPVEYOR_PULL_REQUEST_NUMBER: '123',
    }, true],
    ['AppVeyor branch build', {
      APPVEYOR: 'true',
      APPVEYOR_REPO_PROVIDER: 'github',
      APPVEYOR_REPO_COMMIT: providerSha,
      APPVEYOR_PULL_REQUEST_HEAD_COMMIT: sourceSha,
    }, false],
    ['AppVeyor PR head checkout', {
      APPVEYOR: 'true',
      APPVEYOR_REPO_PROVIDER: 'github',
      APPVEYOR_REPO_COMMIT: providerSha,
      APPVEYOR_PULL_REQUEST_HEAD_COMMIT: providerSha.toUpperCase(),
      APPVEYOR_PULL_REQUEST_NUMBER: '123',
    }, false],
    ['AppVeyor PR without head commit', {
      APPVEYOR: 'true',
      APPVEYOR_REPO_PROVIDER: 'github',
      APPVEYOR_REPO_COMMIT: providerSha,
      APPVEYOR_PULL_REQUEST_NUMBER: '123',
    }, false],
    ['AppVeyor PR with malformed head commit', {
      APPVEYOR: 'true',
      APPVEYOR_REPO_PROVIDER: 'github',
      APPVEYOR_REPO_COMMIT: providerSha,
      APPVEYOR_PULL_REQUEST_HEAD_COMMIT: 'invalid',
      APPVEYOR_PULL_REQUEST_NUMBER: '123',
    }, false],
    ['AppVeyor PR with malformed number', {
      APPVEYOR: 'true',
      APPVEYOR_REPO_PROVIDER: 'github',
      APPVEYOR_REPO_COMMIT: providerSha,
      APPVEYOR_PULL_REQUEST_HEAD_COMMIT: sourceSha,
      APPVEYOR_PULL_REQUEST_NUMBER: 'invalid',
    }, false],
    ['AppVeyor non-GitHub PR', {
      APPVEYOR: 'true',
      APPVEYOR_REPO_PROVIDER: 'gitlab',
      APPVEYOR_REPO_COMMIT: providerSha,
      APPVEYOR_PULL_REQUEST_HEAD_COMMIT: sourceSha,
      APPVEYOR_PULL_REQUEST_NUMBER: '123',
    }, false],
    ['Bitbucket source SHA', {
      BITBUCKET_BUILD_NUMBER: '1',
      BITBUCKET_COMMIT: providerSha,
      BITBUCKET_PR_ID: '123',
    }, false],
  ]

  for (const [name, env, isMerge] of cases) {
    it(`reports a separate provider merge SHA only with positive evidence: ${name}`, () => {
      const metadata = removeInvalidMetadata(ciFor(env).getCIMetadata())
      assert.strictEqual(metadata['ci.git.merge_commit_sha'], isMerge ? providerSha : undefined)
      if (name === 'Azure PR merge') {
        assert.strictEqual(metadata['git.commit.sha'], sourceSha)
        assert.strictEqual(metadata['git.commit.head.sha'], sourceSha)
      }
    })
  }
})

describe('canonical checkout directory comparison', () => {
  for (const workspace of [
    'C:\\Users\\RUNNER~1\\workspace',
    'C:\\USERS\\RUNNERADMIN\\workspace',
  ]) {
    it(`does not mark a Windows alias of the checkout as custom: ${workspace}`, () => {
      const checkout = 'C:/Users/runneradmin/workspace'
      const canonical = 'C:\\Users\\runneradmin\\workspace'
      const realpathSync = sinon.stub().returns(workspace)
      realpathSync.native = sinon.stub().returns(canonical)
      /**
       * @param {string} command
       * @param {string[]} flags
       */
      const execute = (command, flags) => {
        if (flags.join(' ') === 'rev-parse --show-toplevel') return checkout
        if (flags.join(' ') === 'rev-parse HEAD') return sourceSha
        return ''
      }
      const { getGitMetadata } = proxyquire('../../../src/plugins/util/git', {
        fs: { realpathSync },
        path: path.win32,
        'node:child_process': { execFileSync: execute },
        './git-cache': { cachedExec: execute },
      })
      const metadata = getGitMetadata({ ciWorkspacePath: workspace })
      assert.strictEqual(metadata['git.checkout.root'], checkout)
      assert.strictEqual(metadata['ci.workspace_path'], workspace)
      assert.strictEqual(metadata['git.checkout.is_custom'], undefined)
    })
  }
})

describe('Windows Git repository paths', () => {
  for (const gitDir of ['../.git', 'C:../.git']) {
    it(`preserves the caller's directory for ${gitDir}`, () => {
      const env = { GIT_DIR: gitDir, GIT_WORK_TREE: '..', GIT_COMMON_DIR: '../.git', GIT_ALLOW_PROTOCOL: 'https' }
      const inherited = { ...env }
      const execute = sinon.stub().returns('')
      const utils = proxyquire('../../../src/plugins/util/git', {
        path: path.win32,
        '../../config/helper': { getEnvironmentVariables: () => env },
        'node:child_process': { execFileSync: execute },
        './git-cache': { cachedExec: execute },
      })
      const cwd = sinon.stub(process, 'cwd').returns('C:\\repo\\src')
      try {
        utils.getGitInformationDiscrepancy('C:\\repo')
        assert.ok(execute.called)
        for (const { args } of execute.getCalls()) {
          assert.strictEqual(args[2].cwd, 'C:\\repo')
          assert.deepStrictEqual(args[2].env, {
            GIT_DIR: 'C:\\repo\\.git',
            GIT_WORK_TREE: 'C:\\repo',
            GIT_COMMON_DIR: 'C:\\repo\\.git',
            GIT_ALLOW_PROTOCOL: 'https',
          })
        }
        assert.deepStrictEqual(env, inherited)
      } finally {
        cwd.restore()
      }
    })
  }
})

describe('selected checkout context', () => {
  let directory, originalCwd, root, nested, gitRoot, gitNested

  /**
   * @param {string} cwd
   * @param {string[]} flags
   * @param {string=} input
   */
  function git (cwd, flags, input) {
    return execFileSync('git', flags, { cwd, input, stdio: 'pipe' }).toString().trim()
  }

  /**
   * @param {string} cwd
   * @param {string} message
   */
  function createRepository (cwd, message) {
    fs.mkdirSync(cwd, { recursive: true })
    git(cwd, ['init', '--quiet', '-b', 'juan-fernandez/test'])
    git(cwd, ['fast-import', '--quiet'],
      'commit refs/heads/juan-fernandez/test\ncommitter Test <test@example.com> 1700000000 +0000\n' +
      `data ${message.length}\n${message}\nM 100644 inline file.txt\ndata 4\nfile\n\n`)
    git(cwd, ['reset', '--hard', 'HEAD'])
    git(cwd, ['config', 'remote.origin.url', 'https://example.com/customer.git'])
    return git(cwd, ['rev-parse', 'HEAD'])
  }

  beforeEach(() => {
    originalCwd = process.cwd()
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-checkout-context-')))
    root = path.join(directory, 'root')
    nested = path.join(root, 'tools')
    createRepository(root, 'outer')
    createRepository(nested, 'inner')
    gitRoot = git(root, ['rev-parse', '--show-toplevel'])
    gitNested = git(nested, ['rev-parse', '--show-toplevel'])
  })

  afterEach(() => {
    process.chdir(originalCwd)
    sinon.restore()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  for (const scenario of ['relative', 'absolute', 'mixed', 'common directory', 'gitfile', 'symlink parent']) {
    it(`preserves ${scenario} Git repository paths from a project subdirectory`, () => {
      const subdirectory = path.join(root, 'src')
      fs.mkdirSync(subdirectory)
      const env = { ...process.env, GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' }
      env.GIT_DIR = scenario === 'absolute' || scenario === 'common directory' ? path.join(root, '.git') : '../.git'
      env.GIT_WORK_TREE = scenario === 'absolute' || scenario === 'mixed' ? root : '..'
      if (scenario === 'common directory') env.GIT_COMMON_DIR = '../.git'
      let selected = root
      if (scenario === 'gitfile') {
        fs.writeFileSync(path.join(subdirectory, 'checkout.git'), `gitdir: ${path.join(root, '.git')}\n`)
        env.GIT_DIR = 'checkout.git'
      }
      if (scenario === 'symlink parent') {
        const target = path.join(nested, 'src')
        fs.mkdirSync(target)
        fs.symlinkSync(target, path.join(root, 'alias'), 'junction')
        env.GIT_DIR = '../alias/../.git'
        env.GIT_WORK_TREE = '../alias/..'
        selected = execFileSync('git', ['rev-parse', '--show-toplevel'], {
          cwd: subdirectory, env, stdio: 'pipe',
        }).toString().trim()
      }
      const inherited = { ...env }
      const selectedSha = git(selected, ['rev-parse', 'HEAD'])
      const selectedRoot = git(selected, ['rev-parse', '--show-toplevel'])
      git(selected, ['update-ref', 'refs/remotes/origin/main', selectedSha])
      process.chdir(subdirectory)
      const utils = proxyquire('../../../src/plugins/util/git', {
        '../../config/helper': { getEnvironmentVariables: () => env },
      })
      const metadata = utils.getGitMetadata({ ciWorkspacePath: root })
      assert.strictEqual(metadata['git.checkout.root'], selectedRoot)
      assert.strictEqual(metadata['git.commit.sha'], selectedSha)
      assert.strictEqual(metadata['git.branch'], 'juan-fernandez/test')
      assert.strictEqual(metadata['git.commit.author.name'], 'Test')
      assert.strictEqual(metadata['git.repository_url'], 'https://example.com/customer.git')
      assert.deepStrictEqual(utils.getGitInformationDiscrepancy(selectedRoot), {
        gitRepositoryUrl: 'https://example.com/customer.git', gitCommitSHA: selectedSha,
      })
      assert.deepStrictEqual(utils.getLocalBranches('origin', selectedRoot), ['origin/main'])
      utils.checkAndFetchBranch('main', 'origin', selectedRoot)
      assert.strictEqual(utils.getMergeBase('origin/main', selectedSha, selectedRoot), selectedSha)
      assert.strictEqual(utils.hasLocalGitObject(selectedSha, selectedRoot), true)
      const commits = utils.getLatestCommits(selectedSha, selectedRoot)
      assert.deepStrictEqual(commits, [selectedSha])
      const objects = utils.getCommitsRevList([], commits, false, selectedRoot)
      assert.ok(objects.includes(selectedSha))
      assert.deepStrictEqual(utils.getCommitsRevList([], commits, true, selectedRoot), objects)
      const packs = utils.generatePackFilesForCommits(objects, selectedRoot)
      try {
        assert.strictEqual(packs.length, 1)
        const contents = git(selected, ['verify-pack', '-v', packs[0].replace(/\.pack$/, '.idx')])
        assert.match(contents, new RegExp(`^${selectedSha} commit `, 'm'))
      } finally {
        for (const pack of packs) {
          fs.rmSync(pack, { force: true })
          fs.rmSync(pack.replace(/\.pack$/, '.idx'), { force: true })
        }
      }
      assert.deepStrictEqual(env, inherited)
    })
  }

  for (const recovery of ['unshallow', 'head fetch', 'branch fetch']) {
    it(`preserves relative Git paths and inherited transport policy during ${recovery}`, () => {
      const parentSha = git(root, ['rev-parse', 'HEAD'])
      git(root, ['fast-import', '--quiet'],
        'commit refs/heads/juan-fernandez/test\ncommitter Test <test@example.com> 1700000001 +0000\n' +
        `data 4\nhead\nfrom ${parentSha}\nM 100644 inline file.txt\ndata 4\nhead\n\n`)
      git(root, ['update-ref', 'refs/heads/juan-fernandez/base', parentSha])
      const checkout = path.join(directory, 'recovery')
      git(directory, ['clone', '--quiet', '--depth=1', '--branch', 'juan-fernandez/test',
        pathToFileURL(root).href, checkout])
      const subdirectory = path.join(checkout, 'src')
      fs.mkdirSync(subdirectory)
      process.chdir(subdirectory)
      const env = {
        ...process.env,
        GIT_DIR: '../.git',
        GIT_WORK_TREE: '..',
        GIT_ALLOW_PROTOCOL: 'file',
        GIT_TERMINAL_PROMPT: '0',
      }
      const inherited = { ...env }
      const utils = proxyquire('../../../src/plugins/util/git', {
        '../../config/helper': { getEnvironmentVariables: () => env },
      })
      assert.strictEqual(utils.hasLocalGitObject(parentSha, checkout), false)
      if (recovery === 'unshallow') utils.unshallowRepository(true, undefined, checkout)
      else if (recovery === 'head fetch') utils.fetchHeadCommitSha(parentSha, true, checkout)
      else utils.checkAndFetchBranch('juan-fernandez/base', 'origin', checkout)
      assert.strictEqual(utils.hasLocalGitObject(parentSha, checkout), true)
      assert.strictEqual(git(checkout, ['rev-parse', `${parentSha}^{commit}`]), parentSha)
      assert.deepStrictEqual(env, inherited)
    })
  }

  it('selects the nested clone even when both clones use the same remote URL', () => {
    process.chdir(nested)
    const metadata = gitUtils.getGitMetadata({ ciWorkspacePath: root })
    assert.strictEqual(metadata['git.checkout.root'], gitNested)
    assert.strictEqual(metadata['git.checkout.is_custom'], 'true')
    assert.strictEqual(metadata['ci.workspace_path'], root)
    assert.strictEqual(metadata['git.commit.sha'], git(nested, ['rev-parse', 'HEAD']))
    assert.notStrictEqual(metadata['git.commit.sha'], git(root, ['rev-parse', 'HEAD']))
  })

  it('does not mark an ordinary project subdirectory as a custom checkout', () => {
    const subdirectory = path.join(root, 'src')
    fs.mkdirSync(subdirectory)
    process.chdir(subdirectory)
    const metadata = gitUtils.getGitMetadata({ ciWorkspacePath: root })
    assert.strictEqual(metadata['git.checkout.root'], gitRoot)
    assert.strictEqual(metadata['git.checkout.is_custom'], undefined)
  })

  it('compares canonical directories so workspace symlinks do not imply a custom checkout', () => {
    const alias = path.join(directory, 'alias')
    fs.symlinkSync(root, alias, 'junction')
    process.chdir(root)
    const metadata = gitUtils.getGitMetadata({ ciWorkspacePath: alias })
    assert.strictEqual(metadata['git.checkout.root'], gitRoot)
    assert.strictEqual(metadata['git.checkout.is_custom'], undefined)
    assert.strictEqual(metadata['ci.workspace_path'], alias)
  })

  for (const scenario of [
    { name: 'mirrored GitLab checkout', matched: true },
    { name: 'GitHub checkout', matched: true, github: true },
    { name: 'workspace symlink', matched: true, symlink: true },
    { name: 'tagged commit in a branch pipeline', matched: true, tagged: true },
    { name: 'missing CI branch', matched: true, missingBranch: true },
    { name: 'missing CI repository', matched: true, missingRepository: true },
    { name: 'explicit overrides', matched: true, overrides: true },
    { name: 'different checkout revision', differentRevision: true },
    { name: 'nested checkout with matching revision', nested: true },
    { name: 'missing CI revision', missingRevision: true },
    { name: 'missing CI workspace', missingWorkspace: true },
    { name: 'attached checkout branch', attached: true },
    { name: 'GitLab release tag without local refs', matched: true, release: true },
    { name: 'GitHub release tag without local refs', matched: true, release: true, github: true },
    { name: 'GitLab release tag with ambiguous local refs', matched: true, release: true, ambiguousTags: true },
    {
      name: 'GitHub release tag with ambiguous local refs',
      matched: true,
      release: true,
      ambiguousTags: true,
      github: true,
    },
    { name: 'CI release tag disambiguates a unique local tag', matched: true, release: true, tagged: true },
    { name: 'explicit release tag override', matched: true, release: true, overrides: true },
    { name: 'release tag at a different checkout revision', release: true, differentRevision: true },
    { name: 'release tag in a nested checkout with matching revision', release: true, nested: true },
    { name: 'attached checkout branch in a release pipeline', release: true, attached: true },
    { name: 'Azure PR merge checkout', azure: true, matched: true },
    { name: 'Azure PR source checkout', azure: true, matched: true, sourceCheckout: true },
    { name: 'Azure unrelated revision', azure: true, differentRevision: true },
    { name: 'Azure nested checkout matching the provider merge', azure: true, nested: true },
    { name: 'Azure attached checkout branch', azure: true, attached: true },
    { name: 'Azure PR without merge-ref evidence', azure: true, noMergeRef: true },
    { name: 'Azure missing workspace', azure: true, missingWorkspace: true },
    { name: 'Azure explicit overrides', azure: true, matched: true, overrides: true },
    { name: 'Azure workspace symlink', azure: true, matched: true, symlink: true },
  ]) {
    it(`scopes detached CI identity to the matching checkout: ${scenario.name}`, () => {
      const checkout = scenario.nested ? nested : root
      let azureSourceSha, azureMergeSha
      if (scenario.azure) {
        const base = git(checkout, ['rev-parse', 'HEAD'])
        git(checkout, ['fast-import', '--quiet'],
          'commit refs/heads/juan-fernandez/source\nmark :1\n' +
          'committer Test <test@example.com> 1700000001 +0000\ndata 6\nsource\n' +
          `from ${base}\nM 100644 inline source.txt\ndata 6\nsource\n\n` +
          'commit refs/heads/juan-fernandez/merge\n' +
          'committer Test <test@example.com> 1700000002 +0000\ndata 5\nmerge\n' +
          `from ${base}\nmerge :1\nM 100644 inline source.txt\ndata 6\nsource\n\n`)
        azureSourceSha = git(checkout, ['rev-parse', 'refs/heads/juan-fernandez/source'])
        azureMergeSha = git(checkout, ['rev-parse', 'refs/heads/juan-fernandez/merge'])
        assert.notStrictEqual(azureSourceSha, azureMergeSha)
        assert.deepStrictEqual(git(checkout, ['rev-parse', `${azureMergeSha}^`, `${azureMergeSha}^2`]).split('\n'),
          [base, azureSourceSha])
        git(checkout, ['reset', '--hard', scenario.differentRevision
          ? base
          : scenario.sourceCheckout ? azureSourceSha : azureMergeSha])
      }
      const sha = git(checkout, ['rev-parse', 'HEAD'])
      const mirror = 'http://mirror.example.test:8080/customer.git'
      const repository = scenario.azure
        ? 'https://dev.azure.com/example/project/_git/customer'
        : scenario.github ? 'https://github.com/example/customer.git' : 'https://example.com/customer.git'
      let workspace = root
      if (scenario.symlink) {
        workspace = path.join(directory, 'alias')
        fs.symlinkSync(root, workspace, 'junction')
      }
      if (!scenario.attached) git(checkout, ['checkout', '--quiet', '--detach', sha])
      if (scenario.tagged) git(checkout, ['update-ref', 'refs/tags/v1.0.0', sha])
      if (scenario.ambiguousTags) {
        git(checkout, ['update-ref', 'refs/tags/v1.0.0', sha])
        git(checkout, ['update-ref', 'refs/tags/v1.1.0', sha])
      }
      git(checkout, ['config', 'remote.origin.url', mirror])
      process.chdir(checkout)
      const ciTag = scenario.release ? 'release-v2' : undefined
      const ciBranch = ciTag || 'ci-branch'
      const ci = ciFor(scenario.azure
        ? {
            TF_BUILD: 'true',
            BUILD_REASON: 'PullRequest',
            BUILD_SOURCEVERSION: azureMergeSha,
            BUILD_SOURCEBRANCH: scenario.noMergeRef ? 'refs/heads/main' : 'refs/pull/123/merge',
            SYSTEM_PULLREQUEST_SOURCECOMMITID: azureSourceSha,
            SYSTEM_PULLREQUEST_SOURCEBRANCH: 'refs/heads/ci-branch',
            BUILD_REPOSITORY_URI: repository,
            BUILD_SOURCESDIRECTORY: scenario.missingWorkspace ? undefined : workspace,
          }
        : scenario.github
          ? {
              GITHUB_ACTIONS: 'true',
              GITHUB_SHA: sha,
              GITHUB_REF: ciTag ? `refs/tags/${ciTag}` : 'refs/heads/ci-branch',
              GITHUB_REPOSITORY: 'example/customer',
              GITHUB_SERVER_URL: 'https://github.com',
              GITHUB_WORKSPACE: workspace,
            }
          : {
              GITLAB_CI: 'true',
              CI_COMMIT_SHA: scenario.missingRevision ? undefined : scenario.differentRevision ? providerSha : sha,
              CI_COMMIT_REF_NAME: scenario.missingBranch ? undefined : ciBranch,
              CI_COMMIT_TAG: ciTag,
              CI_REPOSITORY_URL: scenario.missingRepository ? undefined : repository,
              CI_PROJECT_DIR: scenario.missingWorkspace ? undefined : workspace,
              CI_COMMIT_MESSAGE: 'provider message',
            })
      const overrides = scenario.overrides
        ? {
            'git.branch': 'user-branch',
            'git.repository_url': 'https://example.com/user.git',
            'git.tag': 'user-tag',
          }
        : {}
      if (scenario.azure) {
        const provider = ci.getCIMetadata()
        assert.strictEqual(provider['git.commit.sha'], azureSourceSha)
        assert.strictEqual(provider['ci.git.merge_commit_sha'], scenario.noMergeRef ? undefined : azureMergeSha)
      }
      const { getTestEnvironmentMetadata, getTestLevelsMetadataTags } =
        proxyquire('../../../src/plugins/util/test', {
          './ci': ci,
          './user-provided-git': { getUserProviderGitMetadata: () => overrides },
        })
      const metadata = getTestEnvironmentMetadata('mocha')
      const branch = scenario.overrides
        ? 'user-branch'
        : scenario.attached
          ? 'juan-fernandez/test'
          : scenario.matched && !scenario.missingBranch && !(scenario.github && scenario.release) ? ciBranch : undefined
      const repositoryUrl = scenario.overrides
        ? overrides['git.repository_url']
        : scenario.matched && !scenario.missingRepository ? repository : mirror
      const tag = scenario.overrides
        ? 'user-tag'
        : scenario.matched && scenario.release ? ciTag : scenario.tagged ? 'v1.0.0' : undefined
      for (const tags of [metadata, getTestLevelsMetadataTags(metadata)]) {
        assert.strictEqual(tags['git.branch'], branch)
        assert.strictEqual(tags['git.tag'], tag)
        assert.strictEqual(tags['git.repository_url'], repositoryUrl)
        assert.strictEqual(tags['git.commit.sha'], sha)
        assert.strictEqual(tags['git.checkout.root'], scenario.nested ? gitNested : gitRoot)
        if (scenario.azure) {
          assert.strictEqual(tags['ci.git.merge_commit_sha'], scenario.noMergeRef ? undefined : azureMergeSha)
        }
      }
      const commitMessage = scenario.azure && !scenario.differentRevision
        ? scenario.sourceCheckout ? 'source' : 'merge'
        : scenario.nested ? 'inner' : 'outer'
      assert.strictEqual(metadata['git.commit.message'].trim(), commitMessage)
      assert.strictEqual(metadata['git.checkout.is_custom'], scenario.nested ? 'true' : undefined)
      assert.strictEqual(gitUtils.getRepositoryUrl(checkout), mirror)
    })
  }

  it('keeps history discovery and packed objects in the selected checkout after cwd changes', () => {
    process.chdir(nested)
    const metadata = gitUtils.getGitMetadata({ ciWorkspacePath: root })
    const selectedSha = metadata['git.commit.sha']
    git(nested, ['config', 'remote.origin.url', 'https://example.com/tools.git'])
    process.chdir(root)

    assert.strictEqual(gitUtils.getRepositoryUrl(nested), 'https://example.com/tools.git')
    const commits = gitUtils.getLatestCommits(selectedSha, nested)
    assert.deepStrictEqual(commits, [selectedSha])
    const objects = gitUtils.getCommitsRevList([], commits, false, nested)
    const packs = gitUtils.generatePackFilesForCommits(objects, nested)
    assert.strictEqual(packs.length, 1)
    try {
      const contents = git(nested, ['verify-pack', '-v', packs[0].replace(/\.pack$/, '.idx')])
      assert.match(contents, new RegExp(`^${selectedSha} commit `, 'm'))
      assert.doesNotMatch(contents, new RegExp(`^${git(root, ['rev-parse', 'HEAD'])} commit `, 'm'))
    } finally {
      for (const pack of packs) {
        fs.rmSync(pack, { force: true })
        fs.rmSync(pack.replace(/\.pack$/, '.idx'), { force: true })
      }
    }
  })

  it('uploads the selected checkout packfile when cwd changes during the search request', async () => {
    process.chdir(nested)
    const selectedSha = git(nested, ['rev-parse', 'HEAD'])
    const generated = []
    /** @type {{uploaded?: Buffer, searched?: {data: {id: string, type: string}[]}, boundary?: string}} */
    const captured = {}
    const uploader = proxyquire('../../../src/ci-visibility/exporters/git/git_metadata', {
      '../../../config': () => ({ testOptimization: { DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED: false } }),
      '../../../plugins/util/git': {
        ...gitUtils,
        /**
         * @param {string[]} commits
         * @param {string=} cwd
         */
        generatePackFilesForCommits (commits, cwd) {
          const files = gitUtils.generatePackFilesForCommits(commits, cwd)
          generated.push(...files)
          return files
        },
      },
      '../../../exporters/common/request': (payload, options, callback) => {
        if (options.path.endsWith('/search_commits')) {
          captured.searched = JSON.parse(payload)
          process.chdir(root)
          setImmediate(() => callback(null, '{"data":[]}', 200))
        } else {
          captured.boundary = options.headers['Content-Type'].split('boundary=')[1]
          ;(async () => {
            const chunks = []
            for await (const chunk of payload) chunks.push(chunk)
            captured.uploaded = Buffer.concat(chunks)
          })().then(() => callback(null, '', 204), callback)
        }
      },
    })
    try {
      await new Promise((resolve, reject) => {
        uploader.sendGitMetadata(new URL('https://example.com'), { isEvpProxy: false }, undefined,
          err => err ? reject(err) : resolve(undefined), selectedSha, nested)
      })
      const { searched, uploaded, boundary } = captured
      assert.ok(searched)
      assert.ok(uploaded)
      assert.deepStrictEqual(searched.data, [{ id: selectedSha, type: 'commit' }])
      assert.match(uploaded.toString(), new RegExp(`"id":"${selectedSha}"`))
      const pack = path.join(directory, 'uploaded.pack')
      fs.writeFileSync(pack, uploaded.subarray(uploaded.indexOf('PACK'), uploaded.lastIndexOf(`\r\n--${boundary}`)))
      git(nested, ['index-pack', pack])
      const contents = git(nested, ['verify-pack', '-v', pack.replace(/\.pack$/, '.idx')])
      assert.match(contents, new RegExp(`^${selectedSha} commit `, 'm'))
      assert.doesNotMatch(contents, new RegExp(`^${git(root, ['rev-parse', 'HEAD'])} commit `, 'm'))
    } finally {
      for (const pack of generated) {
        fs.rmSync(pack, { force: true })
        fs.rmSync(pack.replace(/\.pack$/, '.idx'), { force: true })
      }
    }
  })

  for (const consumer of ['shared plugin', 'Cypress']) {
    for (const scenario of [
      { name: 'workflow PR', custom: false, files: ['provider-test.js'] },
      { name: 'selected checkout', custom: true, files: ['checkout-test.js'] },
      { name: 'foreign workflow PR', custom: true, foreign: true, files: ['checkout-test.js'] },
      {
        name: 'explicit PR head',
        custom: true,
        overrides: { 'git.commit.head.sha': 'explicit' },
        files: ['explicit-test.js'],
      },
      {
        name: 'explicit base SHA',
        custom: true,
        overrides: { 'git.pull_request.base_branch_sha': 'provider' },
        files: ['checkout-test.js', 'provider-test.js'],
      },
      {
        name: 'explicit remote base branch',
        custom: true,
        foreign: true,
        overrides: { 'git.pull_request.base_branch': 'customer-base' },
        files: ['checkout-test.js'],
      },
      {
        name: 'explicit local base branch',
        custom: true,
        foreign: true,
        overrides: { 'git.pull_request.base_branch': 'customer-local' },
        files: ['checkout-test.js'],
      },
      {
        name: 'unrelated explicit local base branch',
        custom: true,
        foreign: true,
        overrides: { 'git.pull_request.base_branch': 'customer-unrelated' },
        files: [],
        failure: true,
      },
      {
        name: 'explicit base and PR head',
        custom: true,
        overrides: { 'git.pull_request.base_branch_sha': 'provider', 'git.commit.head.sha': 'explicit' },
        files: ['explicit-test.js', 'provider-test.js'],
      },
      {
        name: 'explicit checkout SHA',
        custom: true,
        overrides: { 'git.commit.sha': 'explicit' },
        files: ['explicit-test.js'],
      },
      {
        name: 'malformed checkout SHA',
        custom: true,
        overrides: { 'git.commit.sha': 'invalid' },
        files: ['checkout-test.js'],
      },
    ]) {
      it(`selects impacted-test diff revisions for ${scenario.name} (${consumer})`, async () => {
        const base = git(nested, ['rev-parse', 'HEAD'])
        /** @type {Record<string, string>} */
        const revisions = {}
        for (const [revision, file] of [
          ['provider', 'provider-test.js'], ['checkout', 'checkout-test.js'], ['explicit', 'explicit-test.js'],
        ]) {
          git(nested, ['fast-import', '--quiet'],
            `commit refs/heads/juan-fernandez/${revision}\n` +
            'committer Test <test@example.com> 1700000001 +0000\n' +
            `data ${revision.length}\n${revision}\nfrom ${base}\n` +
            `M 100644 inline ${file}\ndata ${revision.length}\n${revision}\n\n`)
          revisions[revision] = git(nested, ['rev-parse', `refs/heads/juan-fernandez/${revision}`])
        }
        let checkout = revisions.checkout
        if (!scenario.custom) {
          git(nested, ['fast-import', '--quiet'],
            'commit refs/heads/juan-fernandez/merge\n' +
            'committer Test <test@example.com> 1700000002 +0000\ndata 5\nmerge\n' +
            `from ${revisions.provider}\nmerge ${revisions.checkout}\n` +
            'M 100644 inline checkout-test.js\ndata 8\ncheckout\n\n')
          checkout = git(nested, ['rev-parse', 'refs/heads/juan-fernandez/merge'])
        }
        git(nested, ['reset', '--hard', checkout])
        // Every possible base is local; even a failing control can only fetch from this fixture.
        git(nested, ['config', 'remote.origin.url', nested])
        for (const branch of ['main', 'master', 'preprod', 'prod', 'dev', 'development', 'trunk']) {
          git(nested, ['update-ref', `refs/remotes/origin/${branch}`, base])
        }
        git(nested, ['update-ref', 'refs/remotes/origin/customer-base', revisions.provider])
        git(nested, ['update-ref', 'refs/heads/customer-local', revisions.provider])
        git(nested, ['update-ref', 'refs/remotes/origin/customer-local', revisions.checkout])
        git(nested, ['fast-import', '--quiet'],
          'commit refs/heads/customer-unrelated\n' +
          'committer Test <test@example.com> 1700000003 +0000\ndata 9\nunrelated\n' +
          'M 100644 inline unrelated-test.js\ndata 9\nunrelated\n\n')
        git(nested, ['update-ref', 'refs/remotes/origin/customer-unrelated', base])
        process.chdir(nested)

        const overrides = Object.fromEntries(Object.entries(scenario.overrides || {})
          .map(([key, value]) => [key, revisions[value] || value]))
        const metadata = {
          'git.checkout.root': gitNested,
          'git.checkout.is_custom': scenario.custom ? 'true' : undefined,
          'ci.workspace_path': scenario.custom ? gitRoot : gitNested,
          'git.commit.sha': checkout,
          'git.commit.head.sha': scenario.foreign ? 'd'.repeat(40) : revisions.provider,
          'git.pull_request.base_branch_sha': scenario.foreign ? 'c'.repeat(40) : base,
          'git.pull_request.base_branch': 'workflow-main',
          ...overrides,
        }
        const originalMetadata = { ...metadata }
        const testStubs = { getTestEnvironmentMetadata: () => metadata, getCodeOwnersFileEntries: () => [] }
        const userStubs = { getUserProviderGitMetadata: () => overrides }
        let modifiedFiles
        if (consumer === 'shared plugin') {
          const CiPlugin = proxyquire('../../../src/plugins/ci_plugin', {
            './util/test': testStubs,
            './util/user-provided-git': userStubs,
          })
          class CheckoutPlugin extends CiPlugin {
            static id = 'vitest'
          }
          const plugin = new CheckoutPlugin({ _exporter: {} })
          plugin.configure({ enabled: true, tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'vitest_worker' } })
          const resultPromise = new Promise(resolve => {
            const onDone = sinon.spy(result => resolve(result))
            dc.channel('ci:vitest:modified-files').publish({ onDone })
          })
          try {
            const result = await resultPromise
            if (scenario.failure) {
              assert.match(result.err.message, /No modified tests could have been retrieved/)
            } else {
              assert.strictEqual(result.err, null)
            }
            modifiedFiles = result.modifiedFiles
          } finally {
            plugin.configure(false)
          }
        } else {
          const stop = new Error('stop after modified-file discovery')
          const plugin = proxyquire('../../../../datadog-plugin-cypress/src/cypress-plugin', {
            '../../dd-trace/src/plugins/util/test': {
              ...testStubs, getTestParentSpan: () => { throw stop },
            },
            '../../dd-trace/src/plugins/util/user-provided-git': userStubs,
          })
          plugin._isInit = true
          plugin.isImpactedTestsEnabled = true
          await assert.rejects(plugin.beforeRun({}), error => error === stop)
          modifiedFiles = plugin.modifiedFiles
          if (scenario.failure) assert.strictEqual(plugin.isImpactedTestsEnabled, false)
        }
        assert.deepStrictEqual(Object.keys(modifiedFiles || {}).sort(), scenario.files)
        assert.deepStrictEqual(metadata, originalMetadata)
      })
    }
  }

  it('does not share cached command results between independent checkouts', () => {
    const { cachedExec } = proxyquire('../../../src/plugins/util/git-cache', {
      '../../config': () => ({
        DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_ENABLED: true,
        DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_DIR: path.join(directory, 'cache'),
      }),
    })
    const rootSha = cachedExec('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim()
    const nestedSha = cachedExec('git', ['rev-parse', 'HEAD'], { cwd: nested }).toString().trim()
    assert.strictEqual(rootSha, git(root, ['rev-parse', 'HEAD']))
    assert.strictEqual(nestedSha, git(nested, ['rev-parse', 'HEAD']))
    assert.notStrictEqual(rootSha, nestedSha)
  })

  for (const destination of ['refs/heads/upstream-main', 'refs/remotes/origin/main']) {
    for (const remote of ['upstream', '.']) {
      it(`resolves the current branch remote with a custom destination ${destination} (remote=${remote})`, () => {
        git(root, ['remote', 'add', 'upstream', 'https://example.com/upstream.git'])
        git(root, ['config', 'remote.upstream.fetch', `+refs/heads/main:${destination}`])
        git(root, ['update-ref', destination, 'HEAD'])
        git(root, ['config', 'branch.juan-fernandez/test.remote', remote])
        git(root, ['config', 'branch.juan-fernandez/test.merge', remote === '.' ? destination : 'refs/heads/main'])
        git(root, ['config', 'branch.other.remote', 'origin'])

        assert.strictEqual(gitUtils.getGitRemoteName(root), remote === '.' ? 'origin' : remote)
      })
    }
  }

  it('uses the current branch configuration when a tag has the same name', () => {
    git(root, ['remote', 'add', 'upstream', 'https://example.com/upstream.git'])
    git(root, ['update-ref', 'refs/remotes/upstream/main', 'HEAD'])
    git(root, ['update-ref', 'refs/tags/juan-fernandez/test', 'HEAD'])
    git(root, ['config', 'branch.juan-fernandez/test.remote', 'upstream'])
    git(root, ['config', 'branch.juan-fernandez/test.merge', 'refs/heads/main'])
    git(root, ['config', 'branch.other.remote', 'origin'])

    assert.strictEqual(gitUtils.getGitRemoteName(root), 'upstream')
  })

  it('preserves checkout and provider merge identities on every encoded test level', () => {
    process.chdir(nested)
    const { getTestEnvironmentMetadata, getTestLevelsMetadataTags } = proxyquire('../../../src/plugins/util/test', {
      './ci': ciFor({
        GITHUB_ACTIONS: 'true',
        GITHUB_SHA: providerSha,
        GITHUB_REF: 'refs/pull/123/merge',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_WORKSPACE: root,
      }),
      './user-provided-git': { getUserProviderGitMetadata: () => ({}) },
    })
    const metadata = getTestEnvironmentMetadata('mocha')
    const expected = {
      'git.checkout.root': gitNested,
      'git.checkout.is_custom': 'true',
      'ci.workspace_path': root,
      'ci.git.merge_commit_sha': providerSha,
      'git.commit.sha': git(nested, ['rev-parse', 'HEAD']),
    }
    const testLevels = getTestLevelsMetadataTags(metadata)
    for (const [key, value] of Object.entries(expected)) assert.strictEqual(testLevels[key], value, key)

    const encoder = new AgentlessCiVisibilityEncoder({ flush () {} }, { tags: {} })
    encoder.addMetadataTags({ test_levels: testLevels })
    const eventTypes = ['test_session_end', 'test_module_end', 'test_suite_end', 'test']
    for (const type of eventTypes) {
      encoder.encode([{
        trace_id: id('1234abcd1234abcd'),
        span_id: id('1234abcd1234abcd'),
        parent_id: id('0'),
        type,
        name: 'mocha.test',
        resource: 'example',
        service: 'example',
        error: 0,
        start: 0,
        duration: 1,
        meta: {},
        metrics: {},
      }])
    }
    const payload = /** @type {EncodedTestPayload} */ (msgpack.decode(encoder.makePayload(), { useBigInt64: true }))
    assert.deepStrictEqual(payload.events.map(event => event.type), eventTypes)
    for (const event of payload.events) {
      const tags = { ...payload.metadata.test_levels, ...event.content.meta }
      for (const [key, value] of Object.entries(expected)) assert.strictEqual(tags[key], value, `${event.type}: ${key}`)
    }
  })

  it('distinguishes removed shared hooks from local edits in zero-context Git hunks', async () => {
    const { getModifiedFilesForCheckout } = require('../../../src/plugins/util/test')
    const header = "it('first', function (done) {"
    const hook = 'beforeEach(function () { this.timeout(4000) })'
    const footer = '})'
    const body = ['  work()', '  done()']
    const first = [header, ...body, footer]
    const editedHeader = header.replace('function (', 'function(')
    const edited = [editedHeader, ...body, footer]
    const second = "it('second', () => {})"
    const cases = [
      ['pure-before', [hook, ...first], first, true],
      ['mixed-before', [hook, ...first], edited, true],
      ['mixed-after', [...first, hook], [header, ...body, '}) // end'], true],
      ['hook-replaced-by-test', [hook], first, true],
      ['member-hook', [`this.${hook}`], first, true],
      ['suite-timeout', ['this.timeout(4000)'], first, true],
      ['playwright-setup', ['test.use({ colorScheme: "dark" })'], first, true],
      ['setup-expression', ['installFixtures(context)'], first, true],
      ['shared-helper', ['const make = () => build()'], first, true],
      ['between', [...first, hook, ...first], [header, ...body, '});', ...edited], true],
      ['balanced', [hook, ...first], [editedHeader, '  setup()', ...body, footer], true],
      ['growing', [hook, ...first], [editedHeader, '  setup()', '  check()', ...body, footer], true],
      ['multiple', [hook, ...first], [editedHeader, body[0], '  done(null)', footer], true],
      ['merged-bodies', [header, body[0], footer, hook, header, body[1], footer], first, true],
      ['inside-deletion', first, [header, body[1], footer], false],
      ['inside-replacement', first, [header, '  done(null)', footer], false],
      ['inside-growing', first, [header, '  prepare()', '  check()', '  done(null)', footer], false],
      ['header-only', first, edited, false],
      ['header-balanced', first, [editedHeader, '  work();', body[1], footer], false],
      ['header-growing', first, [editedHeader, '  prepare()', '  work();', body[1], footer], false],
      ['header-shrinking', first, [editedHeader, body[1], footer], false],
      ['footer-balanced', first, [header, body[0], '  done(null)', '});'], false],
      ['footer-growing', first, [header, body[0], '  check()', '  done(null)', '});'], false],
      ['footer-shrinking', first, [header, body[0], '  done(null) })'], false],
      ['shifted-footer', first, [header, '  setup()', body[0], '  done(null)', '});'], false],
      ['whole-declaration', first, ["it('renamed', () => {", '  check()', '});'], false],
      ['unparseable-original', ['not valid js!'], first, true],
    ]
    // Exercise Git's byte-counted batch framing with multibyte text before each changed range.
    const prefix = '// café\n'.repeat(6) + 'describe("suite", function () {\n'
    const write = (name, lines) => fs.writeFileSync(path.join(root, `${name}.js`),
      `${prefix}${lines.join('\n')}\n${second}\n})\n`)
    for (const [name, before] of cases) write(name, before)
    git(root, ['add', '--', '*.js'])
    git(root, ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit', '--no-verify', '-m', 'initial tests'])
    const sha = git(root, ['rev-parse', 'HEAD'])
    for (const [name, , after] of cases) write(name, after)
    assert.match(git(root, ['diff', '-U0', '--', 'mixed-before.js']), /@@ -8,2 \+8 @@/)
    assert.match(git(root, ['diff', '-U0', '--', 'pure-before.js']), /@@ -8 \+7,0 @@/)
    assert.match(git(root, ['diff', '-U0', '--', 'header-balanced.js']), /@@ -8,2 \+8,2 @@/)
    assert.match(git(root, ['diff', '-U0', '--', 'footer-balanced.js']), /@@ -10,2 \+10,2 @@/)
    assert.match(git(root, ['diff', '-U0', '--', 'member-hook.js']), /@@ -8 \+8,4 @@/)
    assert.match(git(root, ['diff', '-U0', '--', 'merged-bodies.js']), /@@ -10,3 \+9,0 @@/)
    const files = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: { 'git.commit.sha': sha, 'git.pull_request.base_branch_sha': sha },
      gitRoot: root,
      testFramework: 'mocha',
      candidateFiles: cases.map(([name]) => `${name}.js`),
      getUserProvidedGitMetadata: () => ({}),
    })
    const impacts = {}
    const expected = {}
    for (const [name, , after, shared] of cases) {
      const file = `${name}.js`
      impacts[name] = getTestImpact(path.join(root, file), files[file])
      expected[name] = shared ? {} : { 8: true, [8 + after.length]: false }
    }
    assert.deepStrictEqual(impacts, expected)
  })

  it('drops only complete test deletions and keeps other edits and shared deletions', async () => {
    const { getModifiedFilesForCheckout } = require('../../../src/plugins/util/test')
    const first = 'it("first", fn)'
    const last = 'it("last", fn)'
    const removed = ['it("deleted", () => {', '  check()', '});']
    const body = ['it("edited", () => {', '  keep()', '  remove()', '})']
    const files = {
      'middle.js': [first, ...removed, last],
      'multiple.js': [first, '', ...removed, '', 'it.skip("other", fn)', last],
      'separate.js': [first, ...removed, ...body, last],
      'setup.js': [first, ...removed, 'installSharedSetup()', last],
      'same-line.js': [first, 'installSharedSetup(); it("deleted", fn)', last],
      'literal[1].js': [first, ...removed, last],
      'literal1.js': [first, 'installSharedSetup()', last],
    }
    const write = (name, lines) => fs.writeFileSync(path.join(root, name), `${lines.join('\n')}\n`)
    for (const [name, lines] of Object.entries(files)) write(name, lines)
    git(root, ['add', '--', '*.js'])
    git(root, ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit', '--no-verify', '-m', 'add declarations'])
    const base = git(root, ['rev-parse', 'HEAD'])
    for (const name of Object.keys(files)) write(name, [first, last])
    write('separate.js', [first, body[0], body[1], body[3], last])
    assert.match(git(root, ['diff', '-U0', '--', 'middle.js']), /@@ -2,3 \+1,0 @@/)
    const modified = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: { 'git.pull_request.base_branch_sha': base },
      gitRoot: root,
      testFramework: 'mocha',
      candidateFiles: Object.keys(files).filter(name => name !== 'literal1.js'),
      getUserProvidedGitMetadata: () => ({}),
    })
    assert.deepStrictEqual(modified, {
      'middle.js': [],
      'multiple.js': [],
      'separate.js': [3.5],
      'setup.js': [0],
      'same-line.js': [0],
      'literal[1].js': [],
    })
  })

  it('matches added and removed Git lines across JavaScript separators and shared call sites', async () => {
    const { getModifiedFilesForCheckout } = require('../../../src/plugins/util/test')
    const file = 'separators.js'
    const first = 'it("first", fn)'
    const second = 'it("second", () => {'
    const last = 'it("last", fn)'
    const prefix = 'const text = `a\u2028b`'
    const write = lines => fs.writeFileSync(path.join(root, file), `${lines.join('\n')}\n`)
    write([prefix, first, second, '  check(1)', '  check(2)', '})', last])
    git(root, ['add', '--', file])
    git(root, ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit', '--no-verify', '-m', 'tests with a line separator'])
    const base = git(root, ['rev-parse', 'HEAD'])
    write([prefix, first, second, '  check(2)', '})', last])
    const modified = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: { 'git.pull_request.base_branch_sha': base },
      gitRoot: root,
      testFramework: 'mocha',
      getUserProvidedGitMetadata: () => ({}),
    })
    assert.deepStrictEqual(modified[file], [3.5])
    assert.deepStrictEqual(getTestImpact(path.join(root, file), modified[file]), { 3: false, 4: true, 7: false })
  })

  for (const scoped of [false, true]) {
    it(`preserves declaration impact without Git diff prefixes (scoped=${scoped})`, async () => {
      const { getModifiedFilesForCheckout } = require('../../../src/plugins/util/test')
      const file = 'test file.js'
      const source = 'it("edited", () => {\n  check(1)\n})\nit("sibling", fn)\n'
      fs.writeFileSync(path.join(root, file), source)
      git(root, ['add', '--', file])
      git(root, ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
        'commit', '--no-verify', '-m', 'add tests'])
      const base = git(root, ['rev-parse', 'HEAD'])
      git(root, ['config', 'diff.noprefix', 'true'])
      fs.writeFileSync(path.join(root, file), source.replace('check(1)', 'check(2)'))
      assert.match(git(root, ['diff', '-U0']), /^diff --git test file.js test file.js/m)
      const files = await getModifiedFilesForCheckout({
        testEnvironmentMetadata: { 'git.pull_request.base_branch_sha': base },
        gitRoot: root,
        testFramework: 'playwright',
        candidateFiles: scoped ? [file] : undefined,
        getUserProvidedGitMetadata: () => ({}),
      })
      assert.deepStrictEqual(files, { [file]: [2] })
    })
  }

  it('uses the tested merge checkout for line numbers when the PR base is pinned', async () => {
    const { getModifiedFilesForCheckout } = require('../../../src/plugins/util/test')
    const original = 'it("edited", () => {\n  check(1)\n})\nit("sibling", fn)\n'
    const head = original.replace('check(1)', 'check(2)')
    const insert = 'it("inserted", () => {\n  setup()\n})\n'
    const commit = (ref, parents, source) =>
      `commit refs/heads/${ref}\ncommitter Test <test@example.com> 1700000001 +0000\ndata 4\ntest\n` +
      `${parents}\nM 100644 inline spec.js\ndata ${source.length}\n${source}\n`
    git(root, ['fast-import', '--quiet'],
      commit('base', 'from refs/heads/juan-fernandez/test', original) +
      commit('main-tip', 'from refs/heads/base', insert + original) +
      commit('pr-head', 'from refs/heads/base', head) +
      commit('pr-merge', 'from refs/heads/main-tip\nmerge refs/heads/pr-head', insert + head))
    git(root, ['switch', '--quiet', 'pr-merge'])
    const mergeSha = git(root, ['rev-parse', 'HEAD'])
    const files = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': mergeSha,
        'ci.git.merge_commit_sha': mergeSha,
        'git.commit.head.sha': git(root, ['rev-parse', 'pr-head']),
        'git.pull_request.base_branch_sha': git(root, ['rev-parse', 'base']),
        'git.pull_request.base_branch_head_sha': git(root, ['rev-parse', 'main-tip']),
      },
      gitRoot: root,
      testFramework: 'mocha',
      getUserProvidedGitMetadata: () => ({}),
    })
    const impact = getTestImpact(path.join(root, 'spec.js'), files['spec.js'])
    assert.strictEqual(impact[4], true)
    assert.strictEqual(impact[7], false)
  })

  it('resolves PR merge commits via parent diff on shallow checkouts without fetching base branches', async () => {
    const baseSha = git(root, ['rev-parse', 'HEAD'])
    git(root, ['fast-import', '--quiet'],
      'commit refs/heads/main-tip\n' +
      'committer Test <test@example.com> 1700000001 +0000\ndata 8\nmain-tip\n' +
      `from ${baseSha}\nM 100644 inline main-only.js\ndata 5\nmain\n\n` +
      'commit refs/heads/pr-head\n' +
      'committer Test <test@example.com> 1700000002 +0000\ndata 7\npr-head\n' +
      `from ${baseSha}\nM 100644 inline pr-test.js\ndata 23\nline1\nline2\nline3\nline4\n\n`)
    const mainTipSha = git(root, ['rev-parse', 'refs/heads/main-tip'])
    const prHeadSha = git(root, ['rev-parse', 'refs/heads/pr-head'])
    git(root, ['fast-import', '--quiet'],
      'commit refs/heads/pr-merge\n' +
      'committer Test <test@example.com> 1700000003 +0000\ndata 8\npr-merge\n' +
      `from ${mainTipSha}\nmerge ${prHeadSha}\n` +
      'M 100644 inline main-only.js\ndata 5\nmain\n' +
      'M 100644 inline pr-test.js\ndata 23\nline1\nline2\nline3\nline4\n\n')
    const mergeSha = git(root, ['rev-parse', 'refs/heads/pr-merge'])

    const shallowCheckout = path.join(directory, 'shallow-pr-merge')
    git(directory, ['clone', '--quiet', '--depth=1', '--branch', 'pr-merge',
      pathToFileURL(root).href, shallowCheckout])

    const { getModifiedFilesForCheckout } = require('../../../src/plugins/util/test')
    const fileLevel = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': mergeSha,
        'ci.git.merge_commit_sha': mergeSha,
        'git.commit.head.sha': prHeadSha,
        'git.pull_request.base_branch_head_sha': mainTipSha,
        'git.pull_request.base_branch': 'main',
      },
      gitRoot: shallowCheckout,
      getUserProvidedGitMetadata: () => ({}),
    })
    assert.deepStrictEqual(fileLevel, { 'pr-test.js': [1] })

    const lineLevel = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': mergeSha,
        'ci.git.merge_commit_sha': mergeSha,
        'git.commit.head.sha': prHeadSha,
        'git.pull_request.base_branch_head_sha': mainTipSha,
        'git.pull_request.base_branch': 'main',
      },
      gitRoot: shallowCheckout,
      testFramework: 'jest',
      getUserProvidedGitMetadata: () => ({}),
    })
    assert.deepStrictEqual(lineLevel, { 'pr-test.js': [1, 2, 3, 4] })
  })

  it('skips remote calls on the default branch tip while still detecting working-tree edits', async () => {
    const repo = path.join(directory, 'default-branch-tip')
    git(directory, ['clone', '--quiet', pathToFileURL(root).href, repo])
    const currentBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])
    git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${currentBranch}`])
    // Point remote at an unavailable location to prove no network command is invoked.
    git(repo, ['remote', 'set-url', 'origin', path.join(directory, 'unavailable.git')])

    const { getModifiedFilesForCheckout } = require('../../../src/plugins/util/test')
    const headSha = git(repo, ['rev-parse', 'HEAD'])
    const cleanModified = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': headSha,
        'git.branch': currentBranch,
      },
      gitRoot: repo,
      testFramework: 'jest',
      getUserProvidedGitMetadata: () => ({}),
    })
    assert.deepStrictEqual(cleanModified, {})

    // Unstaged and staged edits to tracked files must still be detected.
    const trackedFile = path.join(repo, 'file.txt')
    fs.writeFileSync(trackedFile, 'file\nedited line\n')
    const unstagedModified = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': headSha,
        'git.branch': currentBranch,
      },
      gitRoot: repo,
      testFramework: 'jest',
      getUserProvidedGitMetadata: () => ({}),
    })
    assert.deepStrictEqual(unstagedModified, { 'file.txt': [1, 2] })

    git(repo, ['add', 'file.txt'])
    const stagedModified = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': headSha,
        'git.branch': currentBranch,
      },
      gitRoot: repo,
      testFramework: 'vitest',
      getUserProvidedGitMetadata: () => ({}),
    })
    assert.deepStrictEqual(stagedModified, { 'file.txt': [1, 2] })
  })

  it('diffs unpushed commits on main against origin/main and excludes pushed release/1.0 (attached and detached)',
    async () => {
      const repo = path.join(directory, 'branch-exclusion-check')
      git(directory, ['clone', '--quiet', pathToFileURL(root).href, repo])
      git(repo, ['remote', 'set-url', 'origin', path.join(directory, 'unavailable.git')])
      const baseSha = git(repo, ['rev-parse', 'HEAD'])
      git(repo, ['checkout', '-B', 'main', baseSha])
      git(repo, ['update-ref', 'refs/remotes/origin/main', baseSha])
      for (const branch of ['master', 'preprod', 'prod', 'dev', 'development', 'trunk']) {
        git(repo, ['update-ref', `refs/remotes/origin/${branch}`, baseSha])
      }
      git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])

      // Add an unpushed local commit on main
      fs.writeFileSync(path.join(repo, 'unpushed.spec.js'), 'test("local", () => {})\n')
      git(repo, ['add', 'unpushed.spec.js'])
      git(repo, [
        '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
        'commit', '-m', 'unpushed commit',
      ])

      const { getModifiedFilesForCheckout } = require('../../../src/plugins/util/test')
      const unpushedModified = await getModifiedFilesForCheckout({
        testEnvironmentMetadata: {
          'git.commit.sha': git(repo, ['rev-parse', 'HEAD']),
          'git.branch': 'main',
        },
        gitRoot: repo,
        testFramework: 'vitest',
        getUserProvidedGitMetadata: () => ({}),
      })
      assert.deepStrictEqual(unpushedModified, { 'unpushed.spec.js': [1] })

      // Simulate a CI push on release/1.0 where origin/release/1.0 === HEAD (attached and detached)
      git(repo, ['checkout', '-b', 'release/1.0'])
      const releaseSha = git(repo, ['rev-parse', 'HEAD'])
      git(repo, ['update-ref', 'refs/remotes/origin/release/1.0', releaseSha])

      const releaseModified = await getModifiedFilesForCheckout({
        testEnvironmentMetadata: {
          'git.commit.sha': releaseSha,
          'git.branch': 'release/1.0',
        },
        gitRoot: repo,
        testFramework: 'vitest',
        getUserProvidedGitMetadata: () => ({}),
      })
      assert.deepStrictEqual(releaseModified, { 'unpushed.spec.js': [1] })

      git(repo, ['checkout', '--detach', releaseSha])
      const detachedWithBranch = await getModifiedFilesForCheckout({
        testEnvironmentMetadata: {
          'git.commit.sha': releaseSha,
          'git.branch': 'release/1.0',
        },
        gitRoot: repo,
        testFramework: 'vitest',
        getUserProvidedGitMetadata: () => ({}),
      })
      assert.deepStrictEqual(detachedWithBranch, { 'unpushed.spec.js': [1] })

      const detachedWithoutBranch = await getModifiedFilesForCheckout({
        testEnvironmentMetadata: {
          'git.commit.sha': releaseSha,
        },
        gitRoot: repo,
        testFramework: 'vitest',
        getUserProvidedGitMetadata: () => ({}),
      })
      assert.deepStrictEqual(detachedWithoutBranch, { 'unpushed.spec.js': [1] })
    })

  it('refreshes fetched base branches even when DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_ENABLED is true', async () => {
    const remoteRepo = path.join(directory, 'single-branch-remote.git')
    git(directory, ['clone', '--quiet', '--bare', pathToFileURL(root).href, remoteRepo])
    const baseSha = git(remoteRepo, ['rev-parse', 'HEAD'])
    git(remoteRepo, ['update-ref', 'refs/heads/main', baseSha])

    const seed = path.join(directory, 'single-branch-seed')
    git(directory, ['clone', '--quiet', '--branch', 'main', pathToFileURL(remoteRepo).href, seed])
    git(seed, ['checkout', '-b', 'feature/impacted'])
    fs.writeFileSync(path.join(seed, 'feature.spec.js'), 'test("feature", () => {})\n')
    git(seed, ['add', 'feature.spec.js'])
    git(seed, [
      '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit', '-m', 'feature commit',
    ])
    git(seed, ['push', '--quiet', 'origin', 'feature/impacted'])

    const singleBranchCheckout = path.join(directory, 'single-branch-checkout')
    git(directory, [
      'clone', '--quiet', '--single-branch', '--branch', 'feature/impacted',
      pathToFileURL(remoteRepo).href, singleBranchCheckout,
    ])

    const cacheDir = path.join(directory, 'git-cache-refresh')
    const previousEnabled = process.env.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_ENABLED
    const previousDir = process.env.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_DIR
    const cacheModules = [
      '../../../src/config',
      '../../../src/plugins/util/git-cache',
      '../../../src/plugins/util/git',
      '../../../src/plugins/util/test',
    ]
    const clearModules = () => {
      for (const mod of cacheModules) {
        delete require.cache[require.resolve(mod)]
      }
    }

    try {
      process.env.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_ENABLED = 'true'
      process.env.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_DIR = cacheDir
      clearModules()
      const { getPullRequestBaseBranchAsync, getPullRequestBaseBranch } = require('../../../src/plugins/util/test')

      assert.strictEqual(await getPullRequestBaseBranchAsync(undefined, singleBranchCheckout), baseSha)

      // Also verify the synchronous helper refreshes after fetching in a fresh single-branch checkout.
      const syncCheckout = path.join(directory, 'single-branch-checkout-sync')
      git(directory, [
        'clone', '--quiet', '--single-branch', '--branch', 'feature/impacted',
        pathToFileURL(remoteRepo).href, syncCheckout,
      ])
      assert.strictEqual(getPullRequestBaseBranch(undefined, syncCheckout), baseSha)
    } finally {
      if (previousEnabled === undefined) {
        delete process.env.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_ENABLED
      } else {
        process.env.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_ENABLED = previousEnabled
      }
      if (previousDir === undefined) {
        delete process.env.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_DIR
      } else {
        process.env.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_DIR = previousDir
      }
      clearModules()
    }
  })

  it('does not serve stale fs-cache entries when working-tree edits or new commits occur on retained metadata',
    async () => {
      const repo = path.join(directory, 'fs-cache-working-tree')
      git(directory, ['clone', '--quiet', pathToFileURL(root).href, repo])
      const baseSha = git(repo, ['rev-parse', 'HEAD'])
      const previousFsCache = process.env.DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE
      const configModule = require.resolve('../../../src/config')
      const fsCacheModule = require.resolve('../../../src/ci-visibility/requests/fs-cache')
      const testUtilModule = require.resolve('../../../src/plugins/util/test')
      const clearModules = () => {
        delete require.cache[configModule]
        delete require.cache[fsCacheModule]
        delete require.cache[testUtilModule]
      }
      const cacheFilePaths = []

      try {
        process.env.DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = 'true'
        clearModules()
        const { buildCacheKey, getCachePath } = require('../../../src/ci-visibility/requests/fs-cache')
        const { getModifiedFilesForCheckout } = require('../../../src/plugins/util/test')
        const expectedKey = buildCacheKey('modified-files', [
          path.resolve(repo),
          baseSha,
          '',
          '',
          baseSha,
          '',
          baseSha,
          '',
          '',
          false,
          'line-v7',
          null,
        ])
        cacheFilePaths.push(getCachePath(expectedKey))

        const callOptions = {
          testEnvironmentMetadata: {
            'git.commit.sha': baseSha,
            'git.pull_request.base_branch_sha': baseSha,
          },
          gitRoot: repo,
          testFramework: 'vitest',
          getUserProvidedGitMetadata: () => ({}),
        }

        assert.deepStrictEqual(await getModifiedFilesForCheckout(callOptions), {})
        assert.strictEqual(fs.existsSync(cacheFilePaths[0]), true)

        // Edit a tracked file without committing: must not return the cached empty map.
        const trackedFile = path.join(repo, 'file.txt')
        const originalContent = fs.readFileSync(trackedFile, 'utf8')
        fs.writeFileSync(trackedFile, originalContent + '\nmodified\n')
        assert.deepStrictEqual(await getModifiedFilesForCheckout(callOptions), { 'file.txt': [1, 2] })

        // Revert back to clean: must immediately reflect empty diff again.
        fs.writeFileSync(trackedFile, originalContent)
        assert.deepStrictEqual(await getModifiedFilesForCheckout(callOptions), {})

        // Commit a new file while retaining the original metadata commit SHA: must not reuse old HEAD's cache.
        fs.writeFileSync(path.join(repo, 'committed.spec.js'), 'test("committed", () => {})\n')
        git(repo, ['add', 'committed.spec.js'])
        git(repo, [
          '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
          'commit', '-m', 'committed change',
        ])
        const newHeadSha = git(repo, ['rev-parse', 'HEAD'])
        const newExpectedKey = buildCacheKey('modified-files', [
          path.resolve(repo),
          baseSha,
          '',
          '',
          newHeadSha,
          '',
          baseSha,
          '',
          '',
          false,
          'line-v7',
          null,
        ])
        cacheFilePaths.push(getCachePath(newExpectedKey))
        assert.deepStrictEqual(await getModifiedFilesForCheckout(callOptions), { 'committed.spec.js': [1] })
        assert.strictEqual(fs.existsSync(cacheFilePaths[1]), true)
      } finally {
        for (const filePath of cacheFilePaths) {
          fs.rmSync(filePath, { force: true })
        }
        if (previousFsCache === undefined) {
          delete process.env.DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE
        } else {
          process.env.DD_EXPERIMENTAL_TEST_REQUESTS_FS_CACHE = previousFsCache
        }
        clearModules()
      }
    })

  it('forwards exporter waitForGitHistoryRecovery from both CiPlugin and CypressPlugin to getModifiedFilesForCheckout',
    async () => {
      const ciWaitStub = sinon.stub().resolves()
      const ciGetModifiedFilesStub = sinon.stub().callsFake(async (options) => {
        await options.waitForGitHistoryRecovery()
        return {}
      })
      const CiPlugin = proxyquire('../../../src/plugins/ci_plugin', {
        './util/test': {
          getTestEnvironmentMetadata: () => ({}),
          getCodeOwnersFileEntries: () => [],
          getModifiedFilesForCheckout: ciGetModifiedFilesStub,
        },
      })
      class TestCiPlugin extends CiPlugin {
        static id = 'vitest'
      }
      const ciPlugin = new TestCiPlugin({ _exporter: { waitForGitHistoryRecovery: ciWaitStub } })
      ciPlugin.configure({ enabled: true, tracing: { DD_TRACE_EXPERIMENTAL_EXPORTER: 'vitest_worker' } })
      try {
        const result = await new Promise(resolve => {
          dc.channel('ci:vitest:modified-files').publish({ onDone: resolve })
        })
        assert.strictEqual(result.err, null)
        sinon.assert.calledOnce(ciGetModifiedFilesStub)
        sinon.assert.calledOnce(ciWaitStub)
      } finally {
        ciPlugin.configure(false)
      }

      const cypressWaitStub = sinon.stub().resolves()
      const cypressGetModifiedFilesStub = sinon.stub().callsFake(async (options) => {
        await options.waitForGitHistoryRecovery()
        return {}
      })
      const stop = new Error('stop after modified-file discovery')
      const cypressPlugin = proxyquire('../../../../datadog-plugin-cypress/src/cypress-plugin', {
        '../../dd-trace/src/plugins/util/test': {
          getTestEnvironmentMetadata: () => ({}),
          getCodeOwnersFileEntries: () => [],
          getModifiedFilesForCheckout: cypressGetModifiedFilesStub,
          getTestParentSpan: () => { throw stop },
        },
      })
      cypressPlugin._isInit = true
      cypressPlugin.isImpactedTestsEnabled = true
      cypressPlugin.tracer = { _tracer: { _exporter: { waitForGitHistoryRecovery: cypressWaitStub } } }
      await assert.rejects(cypressPlugin.beforeRun({}), error => error === stop)
      sinon.assert.calledOnce(cypressGetModifiedFilesStub)
      sinon.assert.calledOnce(cypressWaitStub)
    })

  it('detects shallow boundary commits in merge-heavy shallow clones and recomputes after unshallowing', async () => {
    const remote = path.join(directory, 'shallow-merge-remote')
    const clone = path.join(directory, 'shallow-merge-clone')
    fs.mkdirSync(remote)
    git(remote, ['init', '-b', 'main'])
    const commitFile = (file, content, msg) => {
      fs.writeFileSync(path.join(remote, file), content)
      git(remote, ['add', file])
      git(remote, [
        '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
        'commit', '-m', msg,
      ])
      return git(remote, ['rev-parse', 'HEAD'])
    }

    commitFile('root.spec.js', 'test("root", () => {})\n', 'root')
    const oldBase = commitFile('old.spec.js', 'test("old", () => {})\n', 'old base')
    const closerBase = commitFile('main-only.spec.js', 'test("main", () => {})\n', 'closer base')
    commitFile('main-tip.spec.js', 'test("main tip", () => {})\n', 'main tip')

    git(remote, ['checkout', '-b', 'side', closerBase])
    commitFile('side-1.spec.js', 'test("side 1", () => {})\n', 'side 1')
    const sideTip = commitFile('side-2.spec.js', 'test("side 2", () => {})\n', 'side 2')

    git(remote, ['checkout', '-b', 'feature', oldBase])
    git(remote, [
      '-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'merge', '--no-ff', sideTip, '-m', 'merge side',
    ])
    const featureHead = commitFile('feature-tip.spec.js', 'test("tip", () => {})\n', 'feature tip')

    // Natural depth-4 shallow clone: first-parent path reaches oldBase (depth 3), while the merged
    // side-branch path is cut at side-1 (depth 4), hiding closerBase (depth 5) behind a shallow boundary.
    git(directory, ['clone', '--depth=4', '-b', 'feature', pathToFileURL(remote).href, clone])
    git(clone, ['fetch', '--depth=4', 'origin', 'refs/heads/main:refs/remotes/origin/main'])

    const { hasShallowBoundaryInRangeAsync } = require('../../../src/plugins/util/git')
    const { getModifiedFilesForCheckout } = require('../../../src/plugins/util/test')

    // Confirm real git sees the stale shallow merge base AND our range check catches the shallow boundary.
    assert.strictEqual(git(clone, ['merge-base', 'origin/main', 'feature']), oldBase)
    assert.strictEqual(await hasShallowBoundaryInRangeAsync('origin/main', 'feature', clone), true)

    let unshallowed = false
    const modifiedFiles = await getModifiedFilesForCheckout({
      testEnvironmentMetadata: {
        'git.commit.sha': featureHead,
        'git.branch': 'feature',
        'git.pull_request.base_branch': 'main',
      },
      gitRoot: clone,
      testFramework: 'vitest',
      waitForGitHistoryRecovery: async () => {
        git(clone, ['fetch', '--unshallow', 'origin'])
        unshallowed = true
      },
      getUserProvidedGitMetadata: () => ({}),
    })

    assert.strictEqual(unshallowed, true)
    assert.strictEqual(git(clone, ['merge-base', 'origin/main', 'feature']), closerBase)
    assert.strictEqual(await hasShallowBoundaryInRangeAsync('origin/main', 'feature', clone), false)
    assert.deepStrictEqual(modifiedFiles, {
      'feature-tip.spec.js': [1],
      'side-1.spec.js': [1],
      'side-2.spec.js': [1],
    })
  })
})
