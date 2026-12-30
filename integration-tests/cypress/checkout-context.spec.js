'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

const proxyquire = require('proxyquire').noPreserveCache()
const sinon = require('sinon')

describe('Cypress selected checkout context', () => {
  it('preserves an explicit PR-head SHA and commit message in custom checkout requests', () => {
    const head = 'b'.repeat(40)
    const plugin = proxyquire('../../packages/datadog-plugin-cypress/src/cypress-plugin', {
      '../../dd-trace/src/plugins/util/user-provided-git': {
        getUserProviderGitMetadata: () => ({ 'git.commit.head.sha': head }),
      },
      '../../dd-trace/src/plugins/util/test': {
        getTestEnvironmentMetadata: () => ({
          'git.checkout.root': process.cwd(),
          'git.checkout.is_custom': 'true',
          'git.commit.head.sha': head,
          'git.commit.head.message': 'outer PR message',
          'git.commit.message': 'explicit commit message',
        }),
        getCodeOwnersFileEntries: () => [],
      },
    })

    assert.strictEqual(plugin.testConfiguration.commitHeadSha, head)
    assert.strictEqual(plugin.testConfiguration.commitHeadMessage, undefined)
    assert.strictEqual(plugin.testConfiguration.commitMessage, 'explicit commit message')
  })

  for (const [sha, requestSha] of [['a'.repeat(40), 'a'.repeat(40)], ['invalid', undefined]]) {
    it(`uses only a valid commit SHA in backend requests (${sha})`, () => {
      const metadata = { 'git.checkout.root': process.cwd(), 'git.commit.sha': sha }
      const plugin = proxyquire('../../packages/datadog-plugin-cypress/src/cypress-plugin', {
        '../../dd-trace/src/plugins/util/test': {
          getTestEnvironmentMetadata: () => metadata,
          getCodeOwnersFileEntries: () => [],
        },
      })

      assert.strictEqual(plugin.testConfiguration.sha, requestSha)
      assert.strictEqual(plugin.testEnvironmentMetadata['git.commit.sha'], sha)
    })
  }

  for (const hasBaseSha of [false, true]) {
    it(`keeps modified-file Git reads in the selected root (hasBaseSha=${hasBaseSha})`, async () => {
      const root = path.join(process.cwd(), 'tools')
      const stop = new Error('stop after modified-file discovery')
      const getGitRemoteNameAsync = sinon.stub().resolves('origin')
      const getSourceBranchAsync = sinon.stub().resolves('feature')
      const hasLocalGitObjectAsync = sinon.stub().resolves(true)
      const getMergeBaseAsync = sinon.stub().resolves('base-sha')
      const relative = 'cypress/e2e/test.cy.js'
      const file = `ui/${relative}`
      const original = 'a'.repeat(40)
      const getGitBlobsAsync = sinon.stub().resolves(new Map([[original, '\n'.repeat(6) + 'it("before", fn)\n']]))
      const getRevParseAsync = sinon.stub().resolves('head-sha')
      const hasWorkingTreeChangesAsync = sinon.stub().resolves(false)
      const getGitDiffAsync = sinon.stub()
      getGitDiffAsync.onFirstCall().resolves(`${file}\nsrc/unrelated.js\n`)
      getGitDiffAsync.onSecondCall().resolves([
        `diff --git a/${file} b/${file}`,
        `index ${original}..${'b'.repeat(40)} 100644`,
        '@@ -7 +7,2 @@',
        '-it("before", fn)',
        '+it("after", () => {',
        '+})',
      ].join('\n'))
      const { getModifiedFilesForCheckout } = proxyquire('../../packages/dd-trace/src/plugins/util/test', {
        './git': {
          getGitBlobsAsync,
          getGitRemoteNameAsync,
          getRevParseAsync,
          getSourceBranchAsync,
          hasLocalGitObjectAsync,
          hasWorkingTreeChangesAsync,
          getMergeBaseAsync,
          getGitDiffAsync,
        },
      })
      const plugin = proxyquire('../../packages/datadog-plugin-cypress/src/cypress-plugin', {
        '../../dd-trace/src/plugins/util/test': {
          getTestEnvironmentMetadata: () => ({
            'git.checkout.root': root,
            'ci.workspace_path': process.cwd(),
            'git.pull_request.base_branch': 'main',
            'git.pull_request.base_branch_sha': hasBaseSha ? 'base-sha' : undefined,
            'git.commit.head.sha': 'head-sha',
          }),
          getCodeOwnersFileEntries: () => [],
          getModifiedFilesForCheckout,
          getTestParentSpan: () => { throw stop },
        },
      })
      plugin._isInit = true
      plugin.isImpactedTestsEnabled = true

      const specs = [{ relative, absolute: path.join(root, file) }]
      await assert.rejects(plugin.beforeRun({ specs }), error => error === stop)

      assert.deepStrictEqual(plugin.modifiedFiles, { [file]: [7, 8] })
      sinon.assert.calledTwice(getGitDiffAsync)
      sinon.assert.calledWithMatch(getGitDiffAsync.firstCall, 'base-sha', 'head-sha', root, { nameOnly: true })
      sinon.assert.calledWithMatch(getGitDiffAsync.secondCall, 'base-sha', 'head-sha', root, { paths: [file] })
      sinon.assert.calledOnceWithExactly(getGitBlobsAsync, [original], root)
      sinon.assert.calledOnceWithExactly(getRevParseAsync, 'HEAD', root)
      sinon.assert.calledOnceWithExactly(hasWorkingTreeChangesAsync, root)
      if (hasBaseSha) {
        sinon.assert.notCalled(getGitRemoteNameAsync)
        sinon.assert.notCalled(getSourceBranchAsync)
        sinon.assert.notCalled(getMergeBaseAsync)
      } else {
        sinon.assert.calledOnceWithExactly(getGitRemoteNameAsync, root)
        sinon.assert.calledOnceWithExactly(getSourceBranchAsync, root)
        sinon.assert.calledOnceWithExactly(hasLocalGitObjectAsync, 'main', root)
        sinon.assert.calledOnceWithExactly(getMergeBaseAsync, 'main', 'feature', root)
      }
    })
  }

  for (const custom of [false, true]) {
    it(`uses the selected root and scopes PR-head request overrides (custom=${custom})`, () => {
      const root = path.join(process.cwd(), 'tools')
      const metadata = {
        'git.checkout.root': root,
        'git.checkout.is_custom': custom ? 'true' : undefined,
        'ci.workspace_path': process.cwd(),
        'git.repository_url': 'https://example.com/tools.git',
        'git.commit.sha': 'c'.repeat(40),
        'git.commit.message': 'selected message',
        'git.commit.head.sha': 'outer-pr-head',
        'git.commit.head.message': 'outer PR message',
      }
      const getCodeOwnersFileEntries = sinon.stub().returns([])
      const plugin = proxyquire('../../packages/datadog-plugin-cypress/src/cypress-plugin', {
        '../../dd-trace/src/plugins/util/test': {
          getTestEnvironmentMetadata: () => metadata,
          getCodeOwnersFileEntries,
        },
      })

      assert.strictEqual(plugin.repositoryRoot, root)
      assert.strictEqual(plugin.getCoverageRootDir(), root)
      sinon.assert.calledOnceWithExactly(getCodeOwnersFileEntries, root)
      assert.strictEqual(plugin.testConfiguration.gitRoot, root)
      assert.strictEqual(plugin.testConfiguration.repositoryUrl, metadata['git.repository_url'])
      assert.strictEqual(plugin.testConfiguration.sha, metadata['git.commit.sha'])
      assert.strictEqual(plugin.testConfiguration.commitHeadSha, custom ? undefined : 'outer-pr-head')
      assert.strictEqual(plugin.testConfiguration.commitHeadMessage, custom ? undefined : 'outer PR message')
      assert.strictEqual(plugin.testEnvironmentMetadata['ci.workspace_path'], process.cwd())
      assert.strictEqual(plugin.testEnvironmentMetadata['git.commit.head.sha'], 'outer-pr-head')
    })
  }
})
