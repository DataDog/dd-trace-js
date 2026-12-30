'use strict'

const assert = require('node:assert/strict')
const { execFileSync, execSync } = require('node:child_process')
const os = require('node:os')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const { describe, it, afterEach, beforeEach } = require('mocha')
const nock = require('nock')
const sinon = require('sinon')
const proxyquire = require('proxyquire')

const { assertObjectContains } = require('../../../../../integration-tests/helpers')
require('../../setup/core')
const { getEnvironmentVariables } = require('../../../src/config/helper')
const { GIT_REV_LIST_MAX_BUFFER, isGitAvailable } = require('../../../src/plugins/util/git')

const cachedExecStub = sinon.stub().returns('')

const {
  GIT_COMMIT_SHA,
  GIT_CHECKOUT_ROOT,
  GIT_CHECKOUT_IS_CUSTOM,
  GIT_BRANCH,
  GIT_TAG,
  GIT_REPOSITORY_URL,
  GIT_COMMIT_MESSAGE,
  GIT_COMMIT_COMMITTER_DATE,
  GIT_COMMIT_COMMITTER_EMAIL,
  GIT_COMMIT_COMMITTER_NAME,
  GIT_COMMIT_AUTHOR_DATE,
  GIT_COMMIT_AUTHOR_EMAIL,
  GIT_COMMIT_AUTHOR_NAME,
  CI_WORKSPACE_PATH,
  GIT_COMMIT_HEAD_MESSAGE,
  GIT_COMMIT_HEAD_AUTHOR_DATE,
  GIT_COMMIT_HEAD_AUTHOR_EMAIL,
  GIT_COMMIT_HEAD_AUTHOR_NAME,
  GIT_COMMIT_HEAD_COMMITTER_DATE,
  GIT_COMMIT_HEAD_COMMITTER_EMAIL,
  GIT_COMMIT_HEAD_COMMITTER_NAME,
} = require('../../../src/plugins/util/tags')

const {
  getGitMetadata,
  getLatestCommits,
  unshallowRepository,
  getGitDiff,
  isGitAvailable: isGitAvailableWithStub,
} = proxyquire('../../../src/plugins/util/git', {
  'node:child_process': { execFileSync: cachedExecStub },
  './git-cache': {
    cachedExec: cachedExecStub,
  },
})

function getFakeDirectory () {
  if (os.platform() === 'win32') {
    return `C:${path.sep}tmp`
  }
  return '/tmp'
}

describe('git', () => {
  afterEach(() => {
    cachedExecStub.reset()
    delete process.env.DD_GIT_COMMIT_SHA
    delete process.env.DD_GIT_REPOSITORY_URL
    delete process.env.DD_GIT_BRANCH
    delete process.env.DD_GIT_TAG
    delete process.env.DD_GIT_COMMIT_MESSAGE
    delete process.env.DD_GIT_COMMIT_AUTHOR_NAME
    delete process.env.DD_GIT_COMMIT_AUTHOR_EMAIL
    delete process.env.DD_GIT_COMMIT_AUTHOR_DATE
    delete process.env.DD_GIT_COMMIT_COMMITTER_NAME
    delete process.env.DD_GIT_COMMIT_COMMITTER_EMAIL
    delete process.env.DD_GIT_COMMIT_COMMITTER_DATE
  })

  it('returns ci metadata if it is present and does not call git for those parameters', () => {
    const ciMetadata = {
      commitSHA: 'ciSHA',
      branch: 'myBranch',
      commitMessage: 'myCommitMessage',
      authorName: 'ciAuthorName',
      ciWorkspacePath: 'ciWorkspacePath',
      headCommitSha: 'headCommitSha',
    }
    const metadata = getGitMetadata(ciMetadata)

    assertObjectContains(metadata, {
      [GIT_COMMIT_SHA]: 'ciSHA',
      [GIT_BRANCH]: 'myBranch',
      [GIT_COMMIT_MESSAGE]: 'myCommitMessage',
      [GIT_COMMIT_AUTHOR_NAME]: 'ciAuthorName',
      [CI_WORKSPACE_PATH]: 'ciWorkspacePath',
    })
    assert.notStrictEqual(metadata[GIT_REPOSITORY_URL], 'ciRepositoryUrl')
    sinon.assert.calledWith(cachedExecStub, 'git', ['remote', 'get-url', 'origin'])
    sinon.assert.calledWith(cachedExecStub, 'git',
      ['show', '-s', '--no-show-signature', '--format=%H%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI'])
    sinon.assert.neverCalledWith(cachedExecStub, 'git',
      ['show', '-s', '--no-show-signature', '--format=%H%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B'])
    sinon.assert.neverCalledWith(cachedExecStub, 'git', ['show', '-s', '--no-show-signature', '--format=%B'])
    sinon.assert.neverCalledWith(cachedExecStub, 'git', ['rev-parse', 'HEAD'])
    sinon.assert.neverCalledWith(cachedExecStub, 'git', ['rev-parse', '--abbrev-ref', 'HEAD'])
    sinon.assert.calledWith(cachedExecStub, 'git', ['rev-parse', '--show-toplevel'])
    sinon.assert.calledWith(cachedExecStub,
      'git',
      [
        'show', '-s', '--no-show-signature', '--format=%H%x00%aI%x00%an%x00%ae%x00%cI%x00%cn%x00%ce%x00%B',
        ciMetadata.headCommitSha,
      ]
    )
  })

  it('omits HEAD and only infers a unique tag for a detached checkout', () => {
    cachedExecStub.returns('')
    cachedExecStub.withArgs('git', ['rev-parse', '--abbrev-ref', 'HEAD']).returns('HEAD')
    const tagCommand = cachedExecStub.withArgs('git', ['tag', '--no-column', '--points-at', 'HEAD'])
    tagCommand.returns('v1\n')
    assert.strictEqual(getGitMetadata({})[GIT_TAG], 'v1')
    assert.strictEqual(getGitMetadata({})[GIT_BRANCH], undefined)
    tagCommand.returns('v1\nstable\n')
    assert.strictEqual(getGitMetadata({})[GIT_TAG], undefined)
    cachedExecStub.withArgs('git', ['rev-parse', '--abbrev-ref', 'HEAD']).returns('main')
    assert.strictEqual(getGitMetadata({})[GIT_TAG], undefined)
  })

  it('keeps selected commit discovery separate from HEAD history, including old commits', () => {
    const selected = 'a'.repeat(40)
    cachedExecStub.returns('')
    cachedExecStub.withArgs('git', ['rev-parse', '--verify', selected + '^{commit}']).returns(selected)
    assert.deepStrictEqual(getLatestCommits(selected), [selected])
    sinon.assert.calledWith(cachedExecStub, 'git',
      ['log', '--format=%H', '-n 1000', '--since="1 month ago"', selected, '--'])
    cachedExecStub.withArgs('git', ['rev-parse', '--verify', selected + '^{commit}'])
      .throws(new Error('unknown commit'))
    assert.deepStrictEqual(getLatestCommits(selected), [])
    cachedExecStub.resetHistory()
    assert.deepStrictEqual(getLatestCommits('--all'), [])
    sinon.assert.notCalled(cachedExecStub)
  })

  it('does not crash if git is not available', () => {
    cachedExecStub.returns('')
    const ciMetadata = { repositoryUrl: 'https://github.com/datadog/safe-repository.git' }
    const metadata = getGitMetadata(ciMetadata)

    assert.deepStrictEqual(metadata, {
      [GIT_BRANCH]: '',
      [GIT_COMMIT_MESSAGE]: '',
      [GIT_COMMIT_SHA]: '',
      [GIT_REPOSITORY_URL]: 'https://github.com/datadog/safe-repository.git',
      [CI_WORKSPACE_PATH]: '',
    })
  })

  it('returns all git metadata is git is available', () => {
    const commitMessage = `multi line
      commit message`
    const headCommitMessage = `multi line
      head commit message`

    cachedExecStub
      .onCall(0).returns('ciWorkspacePath')
      .onCall(1).returns(
        ['gitCommitSHA', 'git author', 'git.author@email.com', '2022-02-14T16:22:03-05:00',
          'git committer', 'git.committer@email.com', '2022-02-14T16:23:03-05:00',
          commitMessage].join('\0')
      )
      .onCall(2).returns('gitBranch')
      .onCall(3).returns(false)
      .onCall(4).returns(
        ['headCommitSha', '2022-02-14T16:22:03-05:00', 'git head author', 'git.head.author@email.com',
          '2022-02-14T16:23:03-05:00', 'git head committer', 'git.head.committer@email.com',
          headCommitMessage].join('\0')
      )

    cachedExecStub.withArgs('git', ['remote']).returns('origin')
    cachedExecStub.withArgs('git', ['remote', 'get-url', 'origin'])
      .returns('https://github.com/datadog/safe-repository.git')

    const metadata = getGitMetadata({ tag: 'ciTag', headCommitSha: 'headCommitSha' })

    assert.deepStrictEqual(metadata, {
      [GIT_BRANCH]: 'gitBranch',
      [GIT_TAG]: 'ciTag',
      [GIT_COMMIT_MESSAGE]: commitMessage,
      [GIT_COMMIT_SHA]: 'gitCommitSHA',
      [GIT_REPOSITORY_URL]: 'https://github.com/datadog/safe-repository.git',
      [GIT_COMMIT_AUTHOR_EMAIL]: 'git.author@email.com',
      [GIT_COMMIT_AUTHOR_DATE]: '2022-02-14T16:22:03-05:00',
      [GIT_COMMIT_AUTHOR_NAME]: 'git author',
      [GIT_COMMIT_COMMITTER_EMAIL]: 'git.committer@email.com',
      [GIT_COMMIT_COMMITTER_DATE]: '2022-02-14T16:23:03-05:00',
      [GIT_COMMIT_COMMITTER_NAME]: 'git committer',
      [GIT_COMMIT_HEAD_MESSAGE]: headCommitMessage,
      [GIT_COMMIT_HEAD_AUTHOR_DATE]: '2022-02-14T16:22:03-05:00',
      [GIT_COMMIT_HEAD_AUTHOR_EMAIL]: 'git.head.author@email.com',
      [GIT_COMMIT_HEAD_AUTHOR_NAME]: 'git head author',
      [GIT_COMMIT_HEAD_COMMITTER_DATE]: '2022-02-14T16:23:03-05:00',
      [GIT_COMMIT_HEAD_COMMITTER_EMAIL]: 'git.head.committer@email.com',
      [GIT_COMMIT_HEAD_COMMITTER_NAME]: 'git head committer',
      [CI_WORKSPACE_PATH]: 'ciWorkspacePath',
      [GIT_CHECKOUT_ROOT]: 'ciWorkspacePath',
    })

    sinon.assert.calledWith(cachedExecStub, 'git',
      ['show', '-s', '--no-show-signature', '--format=%H%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B'])
    sinon.assert.neverCalledWith(cachedExecStub, 'git', ['show', '-s', '--no-show-signature', '--format=%B'])
    sinon.assert.neverCalledWith(cachedExecStub, 'git', ['rev-parse', 'HEAD'])
    sinon.assert.calledWith(cachedExecStub, 'git', ['rev-parse', '--abbrev-ref', 'HEAD'])
    sinon.assert.calledWith(cachedExecStub, 'git', ['rev-parse', '--show-toplevel'])
    sinon.assert.calledWith(cachedExecStub, 'git', ['remote', 'get-url', 'origin'])
  })
})

describe('getCommitsRevList', () => {
  it('shares the promised-object retry deadline with the old-root fallback', () => {
    const clock = sinon.useFakeTimers()
    const timeouts = []
    const selected = 'a'.repeat(40)
    const other = 'b'.repeat(40)
    const command = sinon.stub().callsFake((name, flags, options) => {
      timeouts.push(options.timeout)
      if (timeouts.length === 1) {
        clock.tick(3000)
        return other + '\n'
      }
      return selected + '\n'
    })
    const { getCommitsRevList } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: command },
    })
    try {
      assert.deepStrictEqual(getCommitsRevList([], [selected, other], true), [other, selected])
      assert.deepStrictEqual(timeouts, [5000, 2000])
    } finally {
      clock.restore()
    }
  })

  it('does not start an old-root fetch after the promised-object deadline expires', () => {
    const clock = sinon.useFakeTimers()
    const command = sinon.stub().callsFake(() => {
      clock.tick(5000)
      return 'b'.repeat(40) + '\n'
    })
    const { getCommitsRevList } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: command },
    })
    try {
      assert.strictEqual(getCommitsRevList([], ['a'.repeat(40)], true), null)
      sinon.assert.calledOnce(command)
    } finally {
      clock.restore()
    }
  })

  it('preserves user transport restrictions during a promised-object retry', () => {
    const environment = { GIT_ALLOW_PROTOCOL: 'ssh', GIT_NO_LAZY_FETCH: '1' }
    const command = sinon.stub().returns('')
    const { getCommitsRevList } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: command },
      '../../config/helper': { getEnvironmentVariables: () => environment },
    })
    assert.deepStrictEqual(getCommitsRevList([], [], true), [])
    assert.deepStrictEqual(command.getCall(0).args[2].env, environment)
    assert.strictEqual(command.getCall(0).args[2].timeout, 5000)
  })

  it('returns null if retrieving the selected old root fails after another object was found', () => {
    const command = sinon.stub()
    command.onFirstCall().returns('b'.repeat(40) + '\n')
    command.onSecondCall().throws(new Error('selected commit disappeared'))
    const { getCommitsRevList } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: command },
    })
    assert.strictEqual(getCommitsRevList([], ['a'.repeat(40), 'b'.repeat(40)]), null)
  })

  it('gets the commits to upload if the repository is smaller than the limit', () => {
    const logErrorSpy = sinon.spy()

    const { getCommitsRevList } = proxyquire('../../../src/plugins/util/git',
      {
        'node:child_process': {
          execFileSync: (command, flags, options) =>
            execSync(`head -c ${Math.floor(GIT_REV_LIST_MAX_BUFFER * 0.9)} /dev/zero`, options),
        },
        '../../log': {
          error: logErrorSpy,
        },
      }
    )
    getCommitsRevList([], [])
    sinon.assert.notCalled(logErrorSpy)
  })

  it('does not crash and logs the error if the repository is bigger than the limit', () => {
    const logErrorSpy = sinon.spy()

    const { getCommitsRevList } = proxyquire('../../../src/plugins/util/git',
      {
        'node:child_process': {
          execFileSync: (command, flags, options) =>
            execSync(`head -c ${GIT_REV_LIST_MAX_BUFFER * 2} /dev/zero`, options),
        },
        '../../log': {
          error: logErrorSpy,
        },
      }
    )
    getCommitsRevList([], [])
    sinon.assert.called(logErrorSpy)
  })

  it('returns null if the repository is bigger than the limit', () => {
    const { getCommitsRevList } = proxyquire('../../../src/plugins/util/git',
      {
        'node:child_process': {
          execFileSync: (command, flags, options) =>
            execSync(`head -c ${GIT_REV_LIST_MAX_BUFFER * 2} /dev/zero`, options),
        },
      }
    )
    const commitsToUpload = getCommitsRevList([], [])
    assert.strictEqual(commitsToUpload, null)
  })

  it('returns null if execFileSync fails for whatever reason', () => {
    const { getCommitsRevList } = proxyquire('../../../src/plugins/util/git',
      {
        'node:child_process': {
          execFileSync: () => { throw new Error('error!') },
        },
      }
    )
    const commitsToUpload = getCommitsRevList([], [])
    assert.strictEqual(commitsToUpload, null)
  })
})

describe('generatePackFilesForCommits', () => {
  let tmpdirStub, statSyncStub
  const fakeDirectory = getFakeDirectory()

  beforeEach(() => {
    tmpdirStub = sinon.stub(os, 'tmpdir').returns(fakeDirectory)
    sinon.stub(process, 'cwd').returns('cwd')
    const realStatSync = fs.statSync
    statSyncStub = sinon.stub(fs, 'statSync').callsFake((p, ...args) =>
      p === fakeDirectory || p === 'cwd'
        ? { isDirectory: () => true }
        : realStatSync(p, ...args)
    )
  })

  afterEach(() => {
    sinon.restore()
  })

  it('creates pack files in temporary path without using git cache', () => {
    const execFileSyncSpy = sinon.stub().returns(Buffer.from('commitSHA\n'))
    const cachedExecSpy = sinon.stub()
    const randomUUID = sinon.stub().returns('11111111-2222-4333-8444-555555555555')

    const { generatePackFilesForCommits } = proxyquire('../../../src/plugins/util/git',
      {
        'node:child_process': {
          execFileSync: execFileSyncSpy,
        },
        'node:crypto': {
          randomUUID,
        },
        './git-cache': {
          cachedExec: cachedExecSpy,
        },
      }
    )

    const temporaryPath = path.join(fakeDirectory, '11111111222243338444555555555555')
    const packFilesToUpload = generatePackFilesForCommits(['commitSHA'])
    assert.deepStrictEqual(packFilesToUpload, [`${temporaryPath}-commitSHA.pack`])
    sinon.assert.calledOnce(execFileSyncSpy)
    sinon.assert.notCalled(cachedExecSpy)
  })

  it('creates pack files in cwd with an exclusive prefix if the temporary path fails', () => {
    const execFileSyncSpy = sinon.stub().onCall(0).throws().onCall(1).returns(Buffer.from('commitSHA\n'))
    const logError = sinon.spy()
    const randomUUID = sinon.stub()
      .onCall(0).returns('11111111-2222-4333-8444-555555555555')
      .onCall(1).returns('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')

    const cwdPath = path.join('cwd', 'aaaaaaaabbbb4ccc8dddeeeeeeeeeeee')

    const { generatePackFilesForCommits } = proxyquire('../../../src/plugins/util/git',
      {
        'node:child_process': {
          execFileSync: execFileSyncSpy,
        },
        'node:crypto': {
          randomUUID,
        },
        '../../log': { error: logError },
      }
    )

    const packFilesToUpload = generatePackFilesForCommits(['commitSHA'])
    assert.deepStrictEqual(packFilesToUpload, [`${cwdPath}-commitSHA.pack`])
    sinon.assert.notCalled(logError)
  })

  it('generates distinct hyphen-free packfile prefixes for concurrent invocations', () => {
    sinon.stub(Math, 'random').returns(0.1234)
    const execFileSyncSpy = sinon.stub().returns(Buffer.from('commitSHA\n'))

    const { generatePackFilesForCommits } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: execFileSyncSpy },
    })

    const first = generatePackFilesForCommits(['commitSHA'])
    const second = generatePackFilesForCommits(['commitSHA'])

    assert.strictEqual(first.length, 1)
    assert.strictEqual(second.length, 1)
    assert.notStrictEqual(first[0], second[0])
    assert.strictEqual(path.basename(first[0]).split('-')[1], 'commitSHA.pack')
    assert.strictEqual(path.basename(second[0]).split('-')[1], 'commitSHA.pack')
  })

  it('reports an error when both packfile locations fail', () => {
    const error = new Error('Packfile creation failed')
    const logError = sinon.spy()
    const { generatePackFilesForCommits } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: sinon.stub().throws(error) },
      '../../log': { error: logError },
    })

    assert.deepStrictEqual(generatePackFilesForCommits(['commitSHA']), [])
    sinon.assert.calledOnceWithExactly(logError, 'Git plugin error executing fallback git pack-objects command', error)
  })

  it('does not work if tmpdir does not return a folder', () => {
    tmpdirStub.restore()
    statSyncStub.restore()
    sinon.stub(os, 'tmpdir').returns('; echo hey')
    const execFileSyncSpy = sinon.stub().onCall(0).throws().onCall(1).returns(Buffer.from('commitSHA\n'))

    const { generatePackFilesForCommits } = proxyquire('../../../src/plugins/util/git',
      {
        'node:child_process': {
          execFileSync: execFileSyncSpy,
        },
      }
    )
    const packFilesToUpload = generatePackFilesForCommits(['commitSHA'])
    assert.deepStrictEqual(packFilesToUpload, [])
  })
})

describe('unshallowRepository', () => {
  afterEach(() => {
    cachedExecStub.reset()
  })

  it('works for the usual case', () => {
    cachedExecStub
      .onCall(0).returns(
        'git version 2.39.0'
      )
      .onCall(1).returns('origin\nupstream')
      .onCall(2).returns('refs/heads/main')
      .onCall(3).returns('origin')
      .onCall(4).returns('daede5785233abb1a3cb76b9453d4eb5b98290b3')

    const options = [
      'fetch',
      '--shallow-since="1 month ago"',
      '--update-shallow',
      '--filter=blob:none',
      '--recurse-submodules=no',
      'origin',
      'daede5785233abb1a3cb76b9453d4eb5b98290b3',
    ]

    unshallowRepository(false)
    sinon.assert.calledWith(cachedExecStub, 'git', options, { stdio: 'pipe', env: getEnvironmentVariables() })
  })

  it('bounds targeted recovery without shortening an ordinary unshallow fetch', () => {
    const selected = 'a'.repeat(40)
    cachedExecStub.onCall(0).returns('git version 2.39.0')
    cachedExecStub.onCall(1).returns('origin\nupstream')
    cachedExecStub.onCall(2).returns('refs/heads/main')
    cachedExecStub.onCall(3).returns('upstream')
    cachedExecStub.onCall(4).returns('b'.repeat(40))

    unshallowRepository(false, selected)

    sinon.assert.calledWith(cachedExecStub, 'git', [
      'fetch', '--shallow-since="1 month ago"', '--update-shallow', '--filter=blob:none', '--recurse-submodules=no',
      'upstream', selected,
    ], { stdio: 'pipe', env: getEnvironmentVariables(), timeout: 5000 })
  })

  it('keeps ordinary unshallow timing when the selected SHA is HEAD', () => {
    const selected = 'a'.repeat(40)
    cachedExecStub.onCall(0).returns('git version 2.39.0')
    cachedExecStub.onCall(1).returns('origin\nupstream')
    cachedExecStub.onCall(2).returns('refs/heads/main')
    cachedExecStub.onCall(3).returns('origin')
    cachedExecStub.onCall(4).returns(selected)

    unshallowRepository(false, selected)

    sinon.assert.calledWith(cachedExecStub, 'git', [
      'fetch', '--shallow-since="1 month ago"', '--update-shallow', '--filter=blob:none', '--recurse-submodules=no',
      'origin', selected,
    ], { stdio: 'pipe', env: getEnvironmentVariables() })
  })

  for (const expired of [false, true]) {
    it(`only falls back to depth one within the targeted recovery deadline (expired=${expired})`, () => {
      const clock = sinon.useFakeTimers()
      try {
        const selected = 'a'.repeat(40)
        cachedExecStub.onCall(0).returns('git version 2.39.0')
        cachedExecStub.onCall(1).returns('origin\nupstream')
        cachedExecStub.onCall(2).returns('refs/heads/main')
        cachedExecStub.onCall(3).returns('origin')
        cachedExecStub.onCall(4).returns('b'.repeat(40))
        cachedExecStub.onCall(5).callsFake(() => {
          clock.tick(expired ? 5000 : 100)
          throw Object.assign(new Error('outside history window'), { status: 128 })
        })
        cachedExecStub.onCall(6).throws(new Error('selected commit is missing'))
        cachedExecStub.onCall(7).returns('')

        unshallowRepository(false, selected)

        if (expired) {
          sinon.assert.callCount(cachedExecStub, 6)
        } else {
          sinon.assert.calledWith(cachedExecStub, 'git', [
            'fetch', '--depth=1', '--update-shallow', '--filter=blob:none', '--recurse-submodules=no',
            'origin', selected,
          ], { stdio: 'pipe', env: getEnvironmentVariables(), timeout: 4900 })
        }
      } finally {
        clock.restore()
      }
    })
  }

  it('works for the usual case with parentOnly', () => {
    cachedExecStub
      .onCall(0).returns(
        'git version 2.39.0'
      )
      .onCall(1).returns('origin\nupstream')
      .onCall(2).returns('refs/heads/main')
      .onCall(3).returns('origin')
      .onCall(4).returns('daede5785233abb1a3cb76b9453d4eb5b98290b3')

    const options = [
      'fetch',
      '--deepen=1',
      '--update-shallow',
      '--filter=blob:none',
      '--recurse-submodules=no',
      'origin',
      'daede5785233abb1a3cb76b9453d4eb5b98290b3',
    ]

    unshallowRepository(true)
    sinon.assert.calledWith(cachedExecStub, 'git', options)
  })

  it('works if the local HEAD is a commit that has not been pushed to the remote', () => {
    cachedExecStub
      .onCall(0).returns(
        'git version 2.39.0'
      )
      .onCall(1).returns('origin\nupstream')
      .onCall(2).returns('refs/heads/main')
      .onCall(3).returns('origin')
      .onCall(4).returns('daede5785233abb1a3cb76b9453d4eb5b98290b3')
      .onCall(5).throws()
      .onCall(6).returns('origin/master')

    const options = [
      'fetch',
      '--shallow-since="1 month ago"',
      '--update-shallow',
      '--filter=blob:none',
      '--recurse-submodules=no',
      'origin',
      'origin/master',
    ]

    unshallowRepository(false)
    sinon.assert.calledWith(cachedExecStub, 'git', options)
  })

  it('works if the CI is working on a detached HEAD or branch tracking hasn’t been set up', () => {
    cachedExecStub
      .onCall(0).returns(
        'git version 2.39.0'
      )
      .onCall(1).returns('origin\nupstream')
      .onCall(2).returns('refs/heads/main')
      .onCall(3).returns('origin')
      .onCall(4).returns('daede5785233abb1a3cb76b9453d4eb5b98290b3')
      .onCall(5).throws()
      .onCall(6).returns('origin/master')
      .onCall(7).throws()

    const options = [
      'fetch',
      '--shallow-since="1 month ago"',
      '--update-shallow',
      '--filter=blob:none',
      '--recurse-submodules=no',
      'origin',
    ]

    unshallowRepository(false)
    sinon.assert.calledWith(cachedExecStub, 'git', options)
  })
})

describe('user credentials', () => {
  afterEach(() => {
    cachedExecStub.reset()
    cachedExecStub.reset()
  })

  it('scrubs https user credentials', () => {
    cachedExecStub
      .onCall(0).returns(
        ['git author', 'git.author@email.com', '2022-02-14T16:22:03-05:00',
          'git committer', 'git.committer@email.com', '2022-02-14T16:23:03-05:00'].join('\0')
      )

    cachedExecStub.withArgs('git', ['remote', 'get-url', 'origin']).returns(
      'https://x-oauth-basic:ghp_safe_characters@github.com/datadog/safe-repository.git')

    const metadata = getGitMetadata({})
    assert.strictEqual(metadata[GIT_REPOSITORY_URL], 'https://github.com/datadog/safe-repository.git')
  })

  it('scrubs ssh user credentials', () => {
    cachedExecStub
      .onCall(0).returns(
        ['git author', 'git.author@email.com', '2022-02-14T16:22:03-05:00',
          'git committer', 'git.committer@email.com', '2022-02-14T16:23:03-05:00'].join('\0')
      )

    cachedExecStub.withArgs('git', ['remote', 'get-url', 'origin']).returns('ssh://username@host.xz:port/path/to/repo.git/')

    const metadata = getGitMetadata({})
    assert.strictEqual(metadata[GIT_REPOSITORY_URL], 'ssh://host.xz:port/path/to/repo.git/')
  })
})

describe('isGitAvailable', () => {
  let originalPath

  beforeEach(() => {
    originalPath = process.env.PATH
  })

  afterEach(() => {
    process.env.PATH = originalPath
  })

  it('returns true if git is available', () => {
    assert.strictEqual(isGitAvailable(), true)
  })

  it('checks whether git can be executed directly', () => {
    assert.strictEqual(isGitAvailableWithStub(), true)
    sinon.assert.calledOnceWithExactly(cachedExecStub, 'git', ['--version'])
  })

  it('returns false if git is not available', () => {
    process.env.PATH = ''

    assert.strictEqual(isGitAvailable(), false)
  })
})

describe('getGitDiff', () => {
  afterEach(() => {
    cachedExecStub.reset()
  })

  it('returns the diff between two commits', () => {
    const expectedDiff = 'diff --git a/file.js b/file.js'
    cachedExecStub.returns(expectedDiff)

    const diff = getGitDiff('base-commit', 'target-commit')

    assert.strictEqual(diff, expectedDiff)
    sinon.assert.calledWith(cachedExecStub, 'git', [
      '-c',
      'core.quotepath=false',
      'diff',
      '-U0',
      '--no-renames',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      'base-commit',
      'target-commit',
    ])
  })

  it('returns the diff between a commit and the current HEAD', () => {
    const expectedDiff = 'diff --git a/file.js b/file.js'
    cachedExecStub.returns(expectedDiff)
    const diff = getGitDiff('base-commit')
    assert.strictEqual(diff, expectedDiff)
    sinon.assert.calledWith(cachedExecStub, 'git', [
      '-c',
      'core.quotepath=false',
      'diff',
      '-U0',
      '--no-renames',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      'base-commit',
    ])
  })

  it('supports name-only diffs and path filters', () => {
    cachedExecStub.returns('src/a.js\nsrc/b.js\n')
    const names = getGitDiff('base-commit', 'target-commit', undefined, { nameOnly: true })
    assert.strictEqual(names, 'src/a.js\nsrc/b.js\n')
    sinon.assert.calledWith(cachedExecStub, 'git', [
      '-c',
      'core.quotepath=false',
      'diff',
      '--name-only',
      '--no-renames',
      'base-commit',
      'target-commit',
    ])

    cachedExecStub.resetHistory()
    getGitDiff('base-commit', 'target-commit', undefined, { paths: ['src/a.js'], skipFetchCheck: true })
    sinon.assert.calledWith(cachedExecStub, 'git', [
      '--literal-pathspecs',
      '-c',
      'core.quotepath=false',
      'diff',
      '-U0',
      '--no-renames',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      'base-commit',
      'target-commit',
      '--',
      'src/a.js',
    ])
    sinon.assert.neverCalledWith(cachedExecStub, 'git', ['cat-file', '-e', 'base-commit'])
  })

  it('returns an empty string when git command fails because SHAs could not be found', () => {
    const logErrorSpy = sinon.spy()

    const { getGitDiff } = proxyquire('../../../src/plugins/util/git',
      {
        'node:child_process': { execFileSync: cachedExecStub },
        './git-cache': {
          cachedExec: cachedExecStub,
        },
        '../../log': {
          error: logErrorSpy,
        },
      }
    )
    cachedExecStub.throws(new Error('git command failed'))

    const diff = getGitDiff('base-commit', 'target-commit')

    sinon.assert.called(logErrorSpy)
    assert.strictEqual(diff, '')
  })
})

describe('getGitRemoteName', () => {
  afterEach(() => {
    cachedExecStub.reset()
  })

  it('short-circuits with a single git remote command when only one remote exists', () => {
    cachedExecStub.onCall(0).returns('upstream\n')

    const { getGitRemoteName } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: cachedExecStub },
      './git-cache': { cachedExec: cachedExecStub },
    })

    assert.strictEqual(getGitRemoteName(), 'upstream')
    sinon.assert.calledOnceWithMatch(cachedExecStub, 'git', ['remote'])
  })

  it('returns effective branch remote when multiple remotes exist', () => {
    cachedExecStub.onCall(0).returns('origin\nupstream\n')
    cachedExecStub.onCall(1).returns('refs/heads/main')
    cachedExecStub.onCall(2).returns('upstream')

    const { getGitRemoteName } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: cachedExecStub },
      './git-cache': { cachedExec: cachedExecStub },
    })

    assert.strictEqual(getGitRemoteName(), 'upstream')
    sinon.assert.calledWith(cachedExecStub, 'git', ['config', '--get', 'branch.main.remote'])
    sinon.assert.callCount(cachedExecStub, 3)
  })

  for (const branch of ['main', 'backup/local-base', 'missing-upstream']) {
    it(`falls back to a configured remote for local upstream of ${branch}`, () => {
      cachedExecStub.onCall(0).returns('backup\norigin\nupstream\n')
      cachedExecStub.onCall(1).returns(`refs/heads/${branch}`)
      cachedExecStub.onCall(2).returns('.')
      cachedExecStub.onCall(3).returns(`branch.${branch}.remote .\n`)
      const { getGitRemoteName } = proxyquire('../../../src/plugins/util/git', {
        'node:child_process': { execFileSync: cachedExecStub },
        './git-cache': { cachedExec: cachedExecStub },
      })

      assert.strictEqual(getGitRemoteName(), 'origin')
    })
  }

  it('prefers origin when upstream and a configured clone remote are not available', () => {
    const logError = sinon.spy()
    cachedExecStub
      .onCall(0).returns('upstream\norigin')
      .onCall(1).throws()
      .onCall(2).throws()
      .onCall(3).throws()

    const { getGitRemoteName } = proxyquire('../../../src/plugins/util/git',
      {
        'node:child_process': { execFileSync: cachedExecStub },
        './git-cache': {
          cachedExec: cachedExecStub,
        },
        '../../log': { error: logError },
      }
    )

    const remoteName = getGitRemoteName()
    assert.strictEqual(remoteName, 'origin')
    sinon.assert.calledWith(cachedExecStub, 'git', ['remote'])
    sinon.assert.notCalled(logError)
  })

  for (const { configured, remotes, expected } of [
    { configured: 'upstream', remotes: 'backup\norigin\nupstream\n', expected: 'upstream' },
    { configured: 'missing', remotes: 'backup\norigin\n', expected: 'origin' },
    { configured: 'missing', remotes: 'backup\nupstream\n', expected: 'backup' },
    { configured: 'upstream', remotes: 'backup\r\nupstream\r\n', expected: 'upstream' },
    { configured: '', remotes: 'backup\nupstream\n', expected: 'backup' },
  ]) {
    it(`selects ${expected} from ${JSON.stringify(remotes)} with configured remote ${configured}`, () => {
      cachedExecStub.onCall(0).returns(remotes)
      cachedExecStub.onCall(1).throws()
      cachedExecStub.onCall(2).returns(configured ? `clone.defaultremotename ${configured}\n` : '')
      const { getGitRemoteName } = proxyquire('../../../src/plugins/util/git', {
        'node:child_process': { execFileSync: cachedExecStub },
        './git-cache': { cachedExec: cachedExecStub },
      })

      assert.strictEqual(getGitRemoteName(), expected)
      sinon.assert.calledWith(cachedExecStub, 'git', [
        'config',
        '--local',
        '--get-regexp',
        String.raw`^(clone\.defaultremotename|branch\..*\.remote)$`,
      ])
    })
  }

  for (const { tracking, expected } of [
    { tracking: 'branch.main.remote upstream\nbranch.release.remote upstream\n', expected: 'upstream' },
    { tracking: 'branch.main.remote upstream\nbranch.other.remote backup\n', expected: 'origin' },
  ]) {
    it(`uses unambiguous checkout-local tracking configuration before falling back to ${expected}`, () => {
      cachedExecStub.onCall(0).returns('backup\norigin\nupstream\n')
      cachedExecStub.onCall(1).throws()
      cachedExecStub.onCall(2).returns(tracking)
      const { getGitRemoteName } = proxyquire('../../../src/plugins/util/git', {
        'node:child_process': { execFileSync: cachedExecStub },
        './git-cache': { cachedExec: cachedExecStub },
      })

      assert.strictEqual(getGitRemoteName(), expected)
    })
  }

  it('reports an error when the remote-list lookup fails', () => {
    const error = new Error('Git is unavailable')
    const logError = sinon.spy()
    cachedExecStub.throws(error)
    const { getGitRemoteName } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: cachedExecStub },
      './git-cache': { cachedExec: cachedExecStub },
      '../../log': { error: logError },
    })

    assert.strictEqual(getGitRemoteName(), 'origin')
    sinon.assert.calledOnceWithExactly(logError, 'Git plugin error executing command', error)
  })

  for (const emptyRemotes of ['', '\n']) {
    it(`returns origin when no remotes are available (${JSON.stringify(emptyRemotes)})`, () => {
      cachedExecStub.onCall(0).returns(emptyRemotes)

      const { getGitRemoteName } = proxyquire('../../../src/plugins/util/git',
        {
          'node:child_process': { execFileSync: cachedExecStub },
          './git-cache': {
            cachedExec: cachedExecStub,
          },
        }
      )

      const remoteName = getGitRemoteName()
      assert.strictEqual(remoteName, 'origin')
      sinon.assert.calledOnce(cachedExecStub)
    })
  }
})

describe('getSourceBranch', () => {
  afterEach(() => {
    cachedExecStub.reset()
  })

  it('returns the current branch name', () => {
    cachedExecStub.returns('feature/my-branch')

    const { getSourceBranch } = proxyquire('../../../src/plugins/util/git',
      {
        './git-cache': {
          cachedExec: cachedExecStub,
        },
      }
    )

    const branch = getSourceBranch()
    assert.strictEqual(branch, 'feature/my-branch')
    sinon.assert.calledWith(cachedExecStub, 'git', ['rev-parse', '--abbrev-ref', 'HEAD'])
  })

  it('returns empty string when git command fails', () => {
    cachedExecStub.throws(new Error('git command failed'))

    const { getSourceBranch } = proxyquire('../../../src/plugins/util/git',
      {
        './git-cache': {
          cachedExec: cachedExecStub,
        },
      }
    )

    const branch = getSourceBranch()
    assert.strictEqual(branch, '')
  })
})

describe('checkAndFetchBranch', () => {
  afterEach(() => {
    cachedExecStub.reset()
  })

  it('does nothing if the branch exists locally', () => {
    cachedExecStub.returns('')
    const { checkAndFetchBranch } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: cachedExecStub },
      './git-cache': { cachedExec: cachedExecStub },
    })
    checkAndFetchBranch('my-branch', 'origin')
    sinon.assert.calledOnceWithMatch(cachedExecStub,
      'git',
      ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/my-branch']
    )
  })

  it('fetches the branch if it does not exist locally but exists on remote', () => {
    const execFileSyncStub = sinon.stub()
    execFileSyncStub.onCall(0).throws() // local show-ref check fails (uncached)
    execFileSyncStub.onCall(1).returns('true') // isShallowRepository
    execFileSyncStub.onCall(2).returns('') // fetch
    cachedExecStub
      .onCall(0).returns(`${'a'.repeat(40)}\trefs/heads/my-branch\n`) // remote ls-remote check passes
    const incrementCountMetricStub = sinon.stub()
    const distributionMetricStub = sinon.stub()
    const { checkAndFetchBranch } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: execFileSyncStub },
      './git-cache': { cachedExec: cachedExecStub },
      '../../ci-visibility/telemetry': {
        incrementCountMetric: incrementCountMetricStub,
        distributionMetric: distributionMetricStub,
      },
    })
    checkAndFetchBranch('my-branch', 'origin')
    sinon.assert.calledWith(execFileSyncStub,
      'git',
      ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/my-branch']
    )
    sinon.assert.calledWith(cachedExecStub,
      'git',
      ['ls-remote', '--heads', 'origin', 'refs/heads/my-branch'],
      { stdio: 'pipe', env: getEnvironmentVariables(), timeout: 2000 }
    )
    sinon.assert.calledWith(execFileSyncStub, 'git', [
      'fetch',
      '--depth=1',
      '--update-shallow',
      '--filter=blob:none',
      '--no-tags',
      '--recurse-submodules=no',
      '--no-write-fetch-head',
      'origin',
      'refs/heads/my-branch:refs/remotes/origin/my-branch',
    ], { stdio: 'pipe', env: getEnvironmentVariables(), timeout: 5000 })
    sinon.assert.calledWith(incrementCountMetricStub, 'git.command', { command: 'show_ref' })
    sinon.assert.calledWith(incrementCountMetricStub, 'git.command', { command: 'ls_remote' })
    sinon.assert.calledWith(incrementCountMetricStub, 'git.command', { command: 'fetch_branch' })
    sinon.assert.calledWith(distributionMetricStub, 'git.command_ms', { command: 'fetch_branch' })
  })

  it('batches multiple missing branches into one ls-remote and one blobless fetch', () => {
    const execFileSyncStub = sinon.stub()
    execFileSyncStub.onCall(0).returns('false') // non-shallow clone preserves full history
    execFileSyncStub.onCall(1).returns('')
    cachedExecStub.onCall(0).returns(
      `${'a'.repeat(40)}\trefs/heads/main\n${'b'.repeat(40)}\trefs/heads/dev\n`
    )
    const { checkAndFetchBranches } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: execFileSyncStub },
      './git-cache': { cachedExec: cachedExecStub },
    })

    checkAndFetchBranches(['main', 'master', 'dev', 'trunk'], 'origin', undefined, {
      existingRemoteBranches: new Set(['master']),
    })

    sinon.assert.calledOnceWithMatch(cachedExecStub, 'git', [
      'ls-remote',
      '--heads',
      'origin',
      'refs/heads/main',
      'refs/heads/dev',
      'refs/heads/trunk',
    ])
    sinon.assert.calledWith(execFileSyncStub, 'git', [
      'fetch',
      '--filter=blob:none',
      '--no-tags',
      '--recurse-submodules=no',
      '--no-write-fetch-head',
      'origin',
      'refs/heads/main:refs/remotes/origin/main',
      'refs/heads/dev:refs/remotes/origin/dev',
    ])
  })

  it('batches missing branches asynchronously into one ls-remote and one blobless fetch', async () => {
    const execFileStub = sinon.stub()
    execFileStub.callsFake((_cmd, flags, _options, cb) => {
      if (flags[0] === 'rev-parse') return cb(null, 'true')
      return cb(null, '')
    })
    const cachedExecAsyncStub = sinon.stub().resolves(
      `${'a'.repeat(40)}\trefs/heads/main\n`
    )
    const { checkAndFetchBranchesAsync } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFile: execFileStub },
      './git-cache': { cachedExecAsync: cachedExecAsyncStub },
    })

    await checkAndFetchBranchesAsync(['main', 'master', 'trunk'], 'origin', undefined, {
      existingRemoteBranches: new Set(['master']),
    })

    sinon.assert.calledOnceWithMatch(cachedExecAsyncStub, 'git', [
      'ls-remote',
      '--heads',
      'origin',
      'refs/heads/main',
      'refs/heads/trunk',
    ])
    sinon.assert.calledWithMatch(execFileStub, 'git', [
      'fetch',
      '--depth=1',
      '--update-shallow',
      '--filter=blob:none',
      '--no-tags',
      '--recurse-submodules=no',
      '--no-write-fetch-head',
      'origin',
      'refs/heads/main:refs/remotes/origin/main',
    ])
  })

  it('probes local refs via show-ref asynchronously when existingRemoteBranches is omitted', async () => {
    const execFileStub = sinon.stub()
    execFileStub.callsFake((_cmd, flags, _options, cb) => {
      if (flags[0] === 'show-ref') {
        return flags[3] === 'refs/remotes/origin/master'
          ? cb(null, '')
          : cb(new Error('not found'))
      }
      if (flags[0] === 'rev-parse') return cb(null, 'false')
      return cb(null, '')
    })
    const cachedExecAsyncStub = sinon.stub().resolves(`${'a'.repeat(40)}\trefs/heads/main\n`)
    const { checkAndFetchBranchesAsync } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFile: execFileStub },
      './git-cache': { cachedExecAsync: cachedExecAsyncStub },
    })

    await checkAndFetchBranchesAsync(['main', 'master'], 'origin')

    sinon.assert.calledOnceWithMatch(cachedExecAsyncStub, 'git', [
      'ls-remote',
      '--heads',
      'origin',
      'refs/heads/main',
    ])
  })

  it('does nothing if the branch does not exist locally or on remote', () => {
    const execFileSyncStub = sinon.stub()
    execFileSyncStub.onCall(0).throws() // local show-ref check fails (uncached)
    cachedExecStub.onCall(0).returns('') // remote ls-remote check finds no branch
    const { checkAndFetchBranch } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: execFileSyncStub },
      './git-cache': { cachedExec: cachedExecStub },
    })
    checkAndFetchBranch('my-branch', 'origin')
    sinon.assert.calledOnceWithMatch(execFileSyncStub,
      'git',
      ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/my-branch']
    )
    sinon.assert.calledWith(cachedExecStub,
      'git',
      ['ls-remote', '--heads', 'origin', 'refs/heads/my-branch'],
      { stdio: 'pipe', env: getEnvironmentVariables(), timeout: 2000 }
    )
  })

  it('does nothing if the remote does not exist', () => {
    const execFileSyncStub = sinon.stub()
    execFileSyncStub.onCall(0).throws() // local show-ref check fails (uncached)
    cachedExecStub.onCall(0).throws(new Error('remote does not exist'))
    const { checkAndFetchBranch } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: execFileSyncStub },
      './git-cache': { cachedExec: cachedExecStub },
    })
    checkAndFetchBranch('my-branch', 'origin')
    sinon.assert.calledOnceWithMatch(execFileSyncStub,
      'git',
      ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/my-branch']
    )
    sinon.assert.calledWith(cachedExecStub,
      'git',
      ['ls-remote', '--heads', 'origin', 'refs/heads/my-branch'],
      { stdio: 'pipe', env: getEnvironmentVariables(), timeout: 2000 }
    )
  })

  it('logs debug if a command throws', () => {
    const logDebugSpy = sinon.spy()
    cachedExecStub.throws(new Error('git command failed'))
    const { checkAndFetchBranch } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: cachedExecStub },
      './git-cache': { cachedExec: cachedExecStub },
      '../../log': { debug: logDebugSpy },
    })
    checkAndFetchBranch('my-branch', 'origin')
    sinon.assert.called(logDebugSpy)
  })
})

describe('getLocalBranches', () => {
  afterEach(() => {
    cachedExecStub.reset()
  })

  it('returns a list of local branches sorted by committer date excluding remote HEAD without caching', () => {
    const execFileSyncStub = sinon.stub()
      .returns('my-origin/HEAD\nmy-origin/branch1\nmy-origin/branch2\nmy-origin/branch3')
    const { getLocalBranches } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: execFileSyncStub },
      './git-cache': { cachedExec: cachedExecStub },
    })
    const branches = getLocalBranches('my-origin')
    assert.deepStrictEqual(branches, ['my-origin/branch1', 'my-origin/branch2', 'my-origin/branch3'])
    sinon.assert.calledWith(execFileSyncStub,
      'git',
      [
        'for-each-ref',
        '--sort=-committerdate',
        '--format=%(refname:short)',
        'refs/remotes/my-origin',
      ]
    )
    sinon.assert.notCalled(cachedExecStub)
  })

  it('returns empty array if command throws and logs an error', () => {
    const logErrorSpy = sinon.spy()
    const execFileSyncStub = sinon.stub().throws(new Error('git command failed'))
    const { getLocalBranches } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: execFileSyncStub },
      '../../log': { error: logErrorSpy },
    })
    const branches = getLocalBranches('origin')
    assert.deepStrictEqual(branches, [])
    sinon.assert.called(logErrorSpy)
  })
})

describe('getMergeBase', () => {
  afterEach(() => {
    cachedExecStub.reset()
  })

  it('returns the merge base commit', () => {
    cachedExecStub.returns('abc123')
    const { getMergeBase } = proxyquire('../../../src/plugins/util/git', {
      './git-cache': { cachedExec: cachedExecStub },
    })
    const mergeBase = getMergeBase('main', 'feature')
    assert.strictEqual(mergeBase, 'abc123')
    sinon.assert.calledWith(cachedExecStub, 'git', ['merge-base', 'main', 'feature'])
  })

  it('returns empty string if command throws', () => {
    const logErrorSpy = sinon.spy()
    cachedExecStub.throws(new Error('git command failed'))
    const { getMergeBase } = proxyquire('../../../src/plugins/util/git', {
      './git-cache': { cachedExec: cachedExecStub },
      '../../log': { error: logErrorSpy },
    })
    const mergeBase = getMergeBase('main', 'feature')
    assert.strictEqual(mergeBase, '')
    sinon.assert.called(logErrorSpy)
  })
})

describe('getCounts', () => {
  afterEach(() => {
    cachedExecStub.reset()
  })

  it('returns the counts of commits ahead and behind', () => {
    cachedExecStub.returns('38\t3')
    const { getCounts } = proxyquire('../../../src/plugins/util/git', {
      './git-cache': { cachedExec: cachedExecStub },
    })
    const counts = getCounts('feature', 'main')
    assert.deepStrictEqual(counts, { behind: 38, ahead: 3 })
    sinon.assert.calledWith(cachedExecStub, 'git', ['rev-list', '--left-right', '--count', 'main...feature'])
  })

  it('returns object with empty values if command throws', () => {
    const logErrorSpy = sinon.spy()
    cachedExecStub.throws(new Error('git command failed'))
    const { getCounts } = proxyquire('../../../src/plugins/util/git', {
      './git-cache': { cachedExec: cachedExecStub },
      '../../log': { error: logErrorSpy },
    })
    const counts = getCounts('feature', 'main')
    assert.deepStrictEqual(counts, { behind: null, ahead: null })
    sinon.assert.called(logErrorSpy)
  })
})

describe('getGitInformationDiscrepancy', () => {
  afterEach(() => {
    cachedExecStub.reset()
  })

  const { getGitInformationDiscrepancy } = proxyquire('../../../src/plugins/util/git',
    {
      'node:child_process': { execFileSync: cachedExecStub },
      './git-cache': {
        cachedExec: cachedExecStub,
      },
    }
  )

  it('returns git repository URL and commit SHA', () => {
    cachedExecStub.withArgs('git', ['rev-parse', '--git-dir']).returns('.git')
    cachedExecStub.withArgs('git', ['remote']).returns('origin')
    cachedExecStub.withArgs('git', ['remote', 'get-url', 'origin'])
      .returns('https://github.com/datadog/safe-repository.git')
    cachedExecStub.withArgs('git', ['rev-parse', 'HEAD']).returns('abc123')

    const result = getGitInformationDiscrepancy()

    assert.deepStrictEqual(result, {
      gitRepositoryUrl: 'https://github.com/datadog/safe-repository.git',
      gitCommitSHA: 'abc123',
    })

    sinon.assert.calledWith(cachedExecStub, 'git', ['remote', 'get-url', 'origin'], {
      stdio: 'pipe', env: getEnvironmentVariables(),
    })
    sinon.assert.calledWith(cachedExecStub, 'git', ['rev-parse', 'HEAD'])
  })

  it('returns empty strings when git commands fail', () => {
    cachedExecStub.throws(new Error('git command failed'))

    const result = getGitInformationDiscrepancy()

    assert.deepStrictEqual(result, {
      gitRepositoryUrl: '',
      gitCommitSHA: '',
    })
  })
})

describe('fetchHeadCommitSha', () => {
  const cachedExecStub = sinon.stub()
  const execFileSyncStub = sinon.stub()
  const logErrorSpy = sinon.spy()
  const environment = {
    PATH: '/test/bin',
    GIT_SSH_COMMAND: 'ssh -F test-config',
    GIT_NO_LAZY_FETCH: '0',
    GIT_ALLOW_PROTOCOL: 'https',
  }
  const { fetchHeadCommitSha } = proxyquire('../../../src/plugins/util/git',
    {
      './git-cache': {
        cachedExec: cachedExecStub,
      },
      'node:child_process': { execFileSync: execFileSyncStub },
      '../../log': { error: logErrorSpy },
      '../../config/helper': { getEnvironmentVariables: () => environment },
    }
  )

  afterEach(() => {
    cachedExecStub.reset()
    execFileSyncStub.reset()
    logErrorSpy.resetHistory()
  })

  beforeEach(() => {
    cachedExecStub.returns('')
    execFileSyncStub.returns('')
  })

  it('preserves the original fetch for a commit that is already available locally', () => {
    cachedExecStub.returns('')

    fetchHeadCommitSha('abc123')

    sinon.assert.calledWithExactly(execFileSyncStub, 'git', ['cat-file', '-e', 'abc123'], {
      stdio: 'pipe',
      env: { ...environment, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
    })
    sinon.assert.neverCalledWith(cachedExecStub, 'git', ['cat-file', '-e', 'abc123'])
    sinon.assert.calledWith(execFileSyncStub, 'git', [
      'fetch',
      '--update-shallow',
      '--filter=blob:none',
      '--recurse-submodules=no',
      '--no-write-fetch-head',
      'origin',
      'abc123',
    ])
  })

  it('fetches only the missing head commit', () => {
    const headSha = 'abc123'
    const remoteName = 'origin'

    execFileSyncStub.withArgs('git', ['cat-file', '-e', headSha]).throws(new Error('Commit is missing'))

    fetchHeadCommitSha(headSha)

    sinon.assert.calledWith(execFileSyncStub,
      'git',
      [
        'fetch',
        '--depth=1',
        '--update-shallow',
        '--filter=blob:none',
        '--recurse-submodules=no',
        '--no-write-fetch-head',
        remoteName,
        headSha,
      ]
    )
  })

  it('logs a failed fetch without throwing', () => {
    cachedExecStub.throws(new Error('Git command failed'))
    execFileSyncStub.throws(new Error('Git command failed'))

    fetchHeadCommitSha('abc123')

    sinon.assert.called(logErrorSpy)
    assert.ok(execFileSyncStub.getCalls().some(call => call.args[1][0] === 'fetch'))
  })

  it('retries the original fetch after a bounded fetch fails', () => {
    execFileSyncStub.withArgs('git', ['cat-file', '-e', 'abc123']).throws(new Error('Commit is missing'))
    execFileSyncStub.withArgs('git', sinon.match.array.startsWith(['fetch']))
      .onFirstCall().throws(new Error('Shallow requests are unsupported'))

    fetchHeadCommitSha('abc123')

    const fetches = execFileSyncStub.getCalls().filter(call => call.args[1][0] === 'fetch')
    assert.strictEqual(fetches.length, 2)
    assert.ok(fetches[0].args[1].includes('--depth=1'))
    assert.ok(!fetches[1].args[1].includes('--depth=1'))
    sinon.assert.calledOnce(logErrorSpy)
  })

  for (const missing of [false, true]) {
    it(`bounds timed-out fetches for a ${missing ? 'missing' : 'local'} commit`, () => {
      const error = Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' })
      execFileSyncStub.withArgs('git', sinon.match.array.startsWith(['fetch'])).throws(error)
      if (missing) {
        execFileSyncStub.withArgs('git', ['cat-file', '-e', 'abc123']).throws(new Error('Commit is missing'))
      }

      assert.strictEqual(fetchHeadCommitSha('abc123'), false)

      const fetches = execFileSyncStub.getCalls().filter(call => call.args[1][0] === 'fetch')
      assert.strictEqual(fetches.length, missing ? 2 : 1)
      for (const call of fetches) {
        assert.strictEqual(call.args[2].timeout, 5000)
      }
      assert.strictEqual(logErrorSpy.callCount, fetches.length)
    })
  }

  it('does not retry a failed original fetch for a local head', () => {
    execFileSyncStub.withArgs('git', sinon.match.array.startsWith(['fetch'])).throws(new Error('Remote is unavailable'))

    fetchHeadCommitSha('abc123')

    assert.strictEqual(execFileSyncStub.getCalls().filter(call => call.args[1][0] === 'fetch').length, 1)
    sinon.assert.calledOnce(logErrorSpy)
  })

  it('suppresses tracing for internal local-object probes', () => {
    const legacyStorage = require('../../../../datadog-core').storage('legacy')
    const probeStates = []
    execFileSyncStub.callsFake((command, flags) => {
      if (flags[0] === 'cat-file') probeStates.push(legacyStorage.getHandle()?.noop)
      return ''
    })

    fetchHeadCommitSha('abc123')

    assert.deepStrictEqual(probeStates, [true])
  })
})

describe('hasShallowBoundaryInRangeAsync', () => {
  it('returns true when rev-list reports a 0-parent commit and false when empty', async () => {
    const execFileStub = sinon.stub()
    execFileStub.onCall(0).callsFake((_cmd, _flags, _options, cb) => cb(null, `${'a'.repeat(40)}\n`))
    execFileStub.onCall(1).callsFake((_cmd, _flags, _options, cb) => cb(null, ''))
    const { hasShallowBoundaryInRangeAsync } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFile: execFileStub },
    })

    assert.strictEqual(await hasShallowBoundaryInRangeAsync('origin/main', 'feature', '/repo'), true)
    assert.strictEqual(await hasShallowBoundaryInRangeAsync('origin/main', 'feature', '/repo'), false)
    sinon.assert.calledWithMatch(execFileStub.firstCall, 'git', [
      'rev-list', '--max-count=1', '--max-parents=0', 'origin/main...feature', '--',
    ])
  })

  it('fails closed and returns true when rev-list errors', async () => {
    const execFileStub = sinon.stub().callsFake((_cmd, _flags, _options, cb) => cb(new Error('bad revision')))
    const { hasShallowBoundaryInRangeAsync } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFile: execFileStub },
    })

    assert.strictEqual(await hasShallowBoundaryInRangeAsync('origin/main', 'feature', '/repo'), true)
  })
})

describe('fetchHeadCommitShaAsync', () => {
  it('retries without --depth=1 after a bounded fetch fails and returns false when all attempts fail', async () => {
    const execFileStub = sinon.stub()
    execFileStub.onCall(0).callsFake((_cmd, _flags, _options, cb) => cb(new Error('shallow lock')))
    execFileStub.onCall(1).callsFake((_cmd, _flags, _options, cb) => cb(null, ''))
    execFileStub.onCall(2).callsFake((_cmd, _flags, _options, cb) => cb(new Error('bounded failed')))
    execFileStub.onCall(3).callsFake((_cmd, _flags, _options, cb) => cb(new Error('unbounded failed')))
    const { fetchHeadCommitShaAsync } = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFile: execFileStub },
    })

    assert.strictEqual(
      await fetchHeadCommitShaAsync('abc123', true, '/repo', { remoteName: 'origin', isLocal: false }),
      false
    )
    assert.ok(execFileStub.getCall(0).args[1].includes('--depth=1'))
    assert.ok(!execFileStub.getCall(1).args[1].includes('--depth=1'))

    assert.strictEqual(
      await fetchHeadCommitShaAsync('def456', true, '/repo', { remoteName: 'origin', isLocal: false }),
      false
    )
    assert.strictEqual(execFileStub.callCount, 4)
  })
})

describe('PR head metadata in shallow repositories', () => {
  let directory
  let checkout
  let remote
  let headSha
  let baseSha
  let getGitMetadata
  let getGitDiff
  let getLatestCommits
  let getCommitsRevList
  let getRepositoryUrl
  let unshallowSelectedRepository
  let fetchSelectedCommit
  let cachedExecSpy
  let globalConfig

  /**
   * @param {string} cwd
   * @param {string[]} flags
   * @param {import('node:child_process').ExecFileSyncOptions} [options]
   */
  function git (cwd, flags, options = {}) {
    return execFileSync('git', flags, { ...options, cwd, stdio: 'pipe' }).toString().trim()
  }

  function listGitObjects () {
    return git(checkout, [
      'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)',
    ]).split('\n').sort()
  }

  /** @param {boolean} legacyGit */
  function getGitUtils (legacyGit) {
    const execute = (command, flags, options) => cachedExecSpy(command, flags, legacyGit
      ? { ...options, env: { ...process.env, ...options?.env, GIT_NO_LAZY_FETCH: '0' } }
      : options)
    return proxyquire('../../../src/plugins/util/git', {
      './git-cache': { cachedExec: execute },
      'node:child_process': { execFileSync: execute },
      os: { tmpdir: () => directory },
    })
  }

  beforeEach(() => {
    globalConfig = undefined
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-trace-pr-head-'))
    remote = path.join(directory, 'remote.git')
    checkout = path.join(directory, 'checkout')
    git(directory, ['init', '--bare', remote])
    git(remote, ['config', 'uploadpack.allowFilter', 'true'])
    git(remote, ['fast-import', '--quiet'], {
      input: `commit refs/heads/juan-fernandez/head
mark :1
committer Test Author <author@example.com> 1700000000 +0000
data 4
root
M 100644 inline history.txt
data 4
root

commit refs/heads/juan-fernandez/head
mark :2
author PR Author <pr-author@example.com> 1700000001 +0000
committer PR Committer <pr-committer@example.com> 1700000002 +0000
data 17
PR head DD_abc123
from :1
M 100644 inline history.txt
data 4
head

commit refs/heads/juan-fernandez/merge
mark :3
committer Test Author <author@example.com> 1700000003 +0000
data 4
base
from :1

commit refs/heads/juan-fernandez/merge
committer Test Author <author@example.com> 1700000004 +0000
data 5
merge
from :3
merge :2

done
`,
    })
    headSha = git(remote, ['rev-parse', 'refs/heads/juan-fernandez/head'])
    baseSha = git(remote, ['rev-parse', `${headSha}^`])
    git(directory, [
      'clone', '--depth=1', '--no-checkout', '--branch', 'juan-fernandez/merge',
      pathToFileURL(remote).href, checkout,
    ])
    git(checkout, ['update-ref', '--no-deref', 'HEAD', git(checkout, ['rev-parse', 'HEAD'])])
    cachedExecSpy = sinon.spy((command, flags, options) => execFileSync(command, flags, {
      stdio: 'pipe',
      ...options,
      cwd: checkout,
      ...(globalConfig ? { env: { ...process.env, ...options?.env, GIT_CONFIG_GLOBAL: globalConfig } } : {}),
    }))
    const gitUtils = proxyquire('../../../src/plugins/util/git', {
      './git-cache': { cachedExec: cachedExecSpy },
      'node:child_process': { execFileSync: cachedExecSpy },
    })
    getGitMetadata = gitUtils.getGitMetadata
    getGitDiff = gitUtils.getGitDiff
    getLatestCommits = gitUtils.getLatestCommits
    getCommitsRevList = gitUtils.getCommitsRevList
    getRepositoryUrl = gitUtils.getRepositoryUrl
    unshallowSelectedRepository = gitUtils.unshallowRepository
    fetchSelectedCommit = gitUtils.fetchHeadCommitSha
  })

  afterEach(() => {
    nock.cleanAll()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  for (const remoteName of ['origin', 'upstream']) {
    for (const collision of [false, true]) {
      for (const recovery of ['unshallow', 'fetch']) {
        it(`uses ${remoteName} for ${recovery} with local branch tracking (collision=${collision})`, () => {
          if (remoteName !== 'origin') git(checkout, ['remote', 'rename', 'origin', remoteName])
          const backup = path.join(directory, 'backup.git')
          git(directory, ['init', '--bare', backup])
          git(checkout, ['remote', 'add', 'backup', backup])
          const localBase = collision ? 'backup/local-base' : 'main'
          git(checkout, ['branch', localBase, 'HEAD'])
          git(checkout, ['checkout', '-b', 'test/local-tracking'])
          git(checkout, ['branch', '--set-upstream-to=' + localBase])
          assert.strictEqual(git(checkout, ['config', '--get', 'branch.test/local-tracking.remote']), '.')
          const originalHead = git(checkout, ['rev-parse', 'HEAD'])
          cachedExecSpy.resetHistory()

          if (recovery === 'unshallow') unshallowSelectedRepository(false, headSha)
          else fetchSelectedCommit(headSha)

          assert.strictEqual(git(checkout, ['rev-parse', `${headSha}^{commit}`]), headSha)
          assert.strictEqual(git(checkout, ['rev-parse', 'HEAD']), originalHead)
          const fetches = cachedExecSpy.getCalls().filter(call => call.args[1][0] === 'fetch')
          assert.ok(fetches.length > 0)
          assert.ok(fetches.every(call => call.args[1].includes(remoteName)))
        })
      }
    }
  }

  for (const remoteName of ['origin', 'upstream']) {
    for (const detached of [false, true]) {
      for (const recovery of ['unshallow', 'fetch']) {
        it(`uses clone -o ${remoteName} over a global default for ${recovery} (detached=${detached})`, () => {
          globalConfig = path.join(directory, 'global.conf')
          git(directory, ['config', '--file', globalConfig, 'clone.defaultRemoteName', 'backup'])
          fs.rmSync(checkout, { recursive: true, force: true })
          git(directory, ['clone', '-o', remoteName, '--depth=1', '--no-checkout', '--branch',
            'juan-fernandez/merge', pathToFileURL(remote).href, checkout], {
            env: { ...process.env, GIT_CONFIG_GLOBAL: globalConfig },
          })
          if (detached) git(checkout, ['update-ref', '--no-deref', 'HEAD', git(checkout, ['rev-parse', 'HEAD'])])
          else git(checkout, ['checkout', '-b', 'test/no-upstream'])
          const backup = path.join(directory, 'backup.git')
          git(directory, ['init', '--bare', backup])
          git(checkout, ['remote', 'add', 'backup', backup])
          const originalHead = git(checkout, ['rev-parse', 'HEAD'])
          cachedExecSpy.resetHistory()

          if (recovery === 'unshallow') unshallowSelectedRepository(false, headSha)
          else fetchSelectedCommit(headSha)

          assert.strictEqual(git(checkout, ['rev-parse', `${headSha}^{commit}`]), headSha)
          assert.strictEqual(git(checkout, ['rev-parse', 'HEAD']), originalHead)
          const fetches = cachedExecSpy.getCalls().filter(call => call.args[1][0] === 'fetch')
          assert.ok(fetches.length > 0)
          assert.ok(fetches.every(call => call.args[1].includes(remoteName)))
        })
      }
    }
  }

  for (const remoteName of ['origin', 'upstream']) {
    for (const detached of [false, true]) {
      for (const recovery of ['unshallow', 'fetch']) {
        it(`uses ${remoteName} for ${recovery} with an unrelated backup remote (detached=${detached})`, () => {
          const backup = path.join(directory, 'backup.git')
          git(directory, ['init', '--bare', backup])
          git(checkout, ['remote', 'add', 'backup', backup])
          if (remoteName !== 'origin') {
            git(checkout, ['remote', 'rename', 'origin', remoteName])
            git(checkout, ['config', 'clone.defaultRemoteName', remoteName])
          }
          if (!detached) git(checkout, ['checkout', '-b', 'test/no-upstream'])
          const originalHead = git(checkout, ['rev-parse', 'HEAD'])
          cachedExecSpy.resetHistory()

          if (recovery === 'unshallow') unshallowSelectedRepository(false, headSha)
          else fetchSelectedCommit(headSha)

          assert.strictEqual(git(checkout, ['rev-parse', `${headSha}^{commit}`]), headSha)
          assert.strictEqual(git(checkout, ['rev-parse', 'HEAD']), originalHead)
          const fetches = cachedExecSpy.getCalls().filter(call => call.args[1][0] === 'fetch')
          assert.ok(fetches.length > 0)
          assert.ok(fetches.every(call => call.args[1].includes(remoteName)))
        })
      }
    }
  }

  for (const remoteName of ['origin', 'upstream']) {
    for (const state of ['tracking', 'detached', 'no-upstream', 'local-tracking']) {
      it(`uses ${remoteName} for metadata and upload URLs with a backup remote (state=${state})`, () => {
        fs.rmSync(checkout, { recursive: true, force: true })
        git(directory, ['clone', '-o', remoteName, '--depth=1', '--no-checkout', '--branch',
          'juan-fernandez/merge', pathToFileURL(remote).href, checkout])
        if (state === 'detached') {
          git(checkout, ['update-ref', '--no-deref', 'HEAD', git(checkout, ['rev-parse', 'HEAD'])])
        } else if (state !== 'tracking') {
          git(checkout, ['checkout', '-b', 'test/local'])
          if (state === 'local-tracking') {
            git(checkout, ['branch', '--set-upstream-to=juan-fernandez/merge'])
          }
        }
        const repositoryUrl = 'https://example.com/checkout.git'
        git(checkout, ['remote', 'set-url', remoteName, repositoryUrl])
        git(checkout, ['remote', 'add', 'backup', 'https://example.com/wrong.git'])
        const head = git(checkout, ['rev-parse', 'HEAD'])
        cachedExecSpy.resetHistory()

        const metadata = getGitMetadata({})

        assert.strictEqual(metadata[GIT_COMMIT_SHA], head)
        assert.strictEqual(metadata[GIT_REPOSITORY_URL], repositoryUrl)
        assert.strictEqual(getRepositoryUrl(), repositoryUrl)
        assert.ok(cachedExecSpy.getCalls().every(call => call.args[1][0] !== 'fetch'))
      })
    }
  }

  it('omits repository URLs when a readable checkout has no remotes', () => {
    git(checkout, ['remote', 'remove', 'origin'])
    const head = git(checkout, ['rev-parse', 'HEAD'])
    cachedExecSpy.resetHistory()

    const metadata = getGitMetadata({})

    assert.strictEqual(metadata[GIT_COMMIT_SHA], head)
    assert.strictEqual(metadata[GIT_REPOSITORY_URL], undefined)
    assert.strictEqual(getRepositoryUrl(), '')
    assert.ok(cachedExecSpy.getCalls().every(call => call.args[1][0] !== 'fetch'))
  })

  for (const [input, expected] of [
    ['deploy@host:org/repo.git', 'host:org/repo.git'],
    ['host:org/repo.git', 'host:org/repo.git'],
    ['deploy@[2001:db8::1]:org/repo.git', '[2001:db8::1]:org/repo.git'],
  ]) {
    it(`reads sanitized SCP-style metadata from the checkout: ${input}`, () => {
      git(checkout, ['remote', 'set-url', 'origin', input])
      const head = git(checkout, ['rev-parse', 'HEAD'])
      cachedExecSpy.resetHistory()

      const metadata = getGitMetadata({})

      assert.strictEqual(metadata[GIT_COMMIT_SHA], head)
      assert.strictEqual(metadata[GIT_REPOSITORY_URL], expected)
      assert.ok(cachedExecSpy.getCalls().every(call => call.args[1][0] !== 'fetch'))
    })
  }

  it('keeps tag discovery unambiguous with forced Git column formatting', () => {
    git(checkout, ['checkout', '--detach', 'HEAD'])
    git(checkout, ['config', 'column.ui', 'always'])
    git(checkout, ['config', 'column.tag', 'always'])
    git(checkout, ['update-ref', 'refs/tags/v1', 'HEAD'])
    assert.strictEqual(getGitMetadata({})[GIT_TAG], 'v1')
    git(checkout, ['update-ref', 'refs/tags/stable', 'HEAD'])
    assert.strictEqual(getGitMetadata({})[GIT_TAG], undefined)
  })

  it('preserves available ancestors when targeted recent-history recovery fails', () => {
    const tree = git(remote, ['rev-parse', baseSha + '^{tree}'])
    const commit = (parent, date, message) => git(remote, ['hash-object', '-w', '-t', 'commit', '--stdin'], {
      input: `tree ${tree}\nparent ${parent}\nauthor Test <test@example.com> ${date} +0000\n` +
        `committer Test <test@example.com> ${date} +0000\n\n${message}\n`,
    })
    const parent = commit(baseSha, 1700000001, 'available ancestor')
    const selected = commit(parent, 1700000002, 'old selection')
    const now = Math.floor(Date.now() / 1000)
    const middle = commit(selected, now - 1, 'middle')
    const head = commit(middle, now, 'checkout')
    git(remote, ['update-ref', 'refs/heads/test/preserve-history', head])
    fs.rmSync(checkout, { recursive: true, force: true })
    git(directory, ['clone', '--depth=4', '--no-checkout', '--branch', 'test/preserve-history',
      pathToFileURL(remote).href, checkout])
    assert.strictEqual(git(checkout, ['rev-list', '--count', 'HEAD']), '4')
    assert.strictEqual(git(checkout, ['merge-base', selected, parent]), parent)

    unshallowSelectedRepository(false, selected)

    assert.strictEqual(git(checkout, ['rev-parse', 'HEAD']), head)
    assert.strictEqual(git(checkout, ['rev-list', '--count', 'HEAD']), '4')
    assert.strictEqual(git(checkout, ['merge-base', selected, parent]), parent)
  })

  it('includes an old selected commit and its tree without walking old ancestors', () => {
    git(checkout, ['fetch', '--unshallow', 'origin'])
    const checkedOutSha = git(checkout, ['rev-parse', 'HEAD'])
    assert.deepStrictEqual(getLatestCommits(headSha), [headSha])
    const objects = getCommitsRevList([], [headSha])
    assert.ok(objects.includes(headSha))
    assert.ok(objects.includes(git(remote, ['rev-parse', headSha + '^{tree}'])))
    assert.ok(!objects.includes(baseSha))
    assert.ok(!objects.includes(checkedOutSha))
  })

  for (const recent of [false, true]) {
    it(`does not restore backend-known ancestors through the old-root fallback (recent=${recent})`, () => {
      git(checkout, ['fetch', '--unshallow', 'origin'])
      let ancestor = headSha
      let known = git(checkout, ['rev-parse', 'HEAD'])
      if (recent) {
        const tree = git(remote, ['rev-parse', headSha + '^{tree}'])
        const now = Math.floor(Date.now() / 1000)
        const commit = (parent, date) => git(remote, ['hash-object', '-w', '-t', 'commit', '--stdin'], {
          input: `tree ${tree}\nparent ${parent}\nauthor Test <test@example.com> ${date} +0000\n` +
            `committer Test <test@example.com> ${date} +0000\n\nrecent\n`,
        })
        ancestor = commit(headSha, now - 1)
        known = commit(ancestor, now)
        git(remote, ['update-ref', 'refs/heads/juan-fernandez/known', known])
        git(checkout, ['fetch', 'origin', 'refs/heads/juan-fernandez/known'])
      }

      assert.deepStrictEqual(getCommitsRevList([known], [ancestor, baseSha]), [])
    })
  }

  it('keeps old-root enumeration bounded when excluding its parent', () => {
    git(checkout, ['fetch', '--unshallow', 'origin'])
    const tree = git(remote, ['rev-parse', headSha + '^{tree}'])

    assert.deepStrictEqual(new Set(getCommitsRevList([baseSha], [headSha])), new Set([headSha, tree]))
  })

  it('does not restore excluded ancestors when the selected root was already enumerated', () => {
    git(checkout, ['fetch', '--unshallow', 'origin'])
    const tree = git(remote, ['rev-parse', headSha + '^{tree}'])
    const now = Math.floor(Date.now() / 1000)
    const selected = git(remote, ['hash-object', '-w', '-t', 'commit', '--stdin'], {
      input: `tree ${tree}\nparent ${headSha}\nauthor Test <test@example.com> ${now} +0000\n` +
        `committer Test <test@example.com> ${now} +0000\n\nselected\n`,
    })
    git(remote, ['update-ref', 'refs/heads/juan-fernandez/selected', selected])
    git(checkout, ['fetch', 'origin', 'refs/heads/juan-fernandez/selected'])

    assert.deepStrictEqual(getCommitsRevList([headSha], [selected, baseSha]), [selected])
  })

  it('preserves an old selected root without its ancestors when excluding an unrelated commit', () => {
    git(checkout, ['fetch', '--unshallow', 'origin'])
    const tree = git(remote, ['rev-parse', headSha + '^{tree}'])
    const known = git(remote, ['hash-object', '-w', '-t', 'commit', '--stdin'], {
      input: `tree ${tree}\nauthor Test <test@example.com> 1700000000 +0000\n` +
        'committer Test <test@example.com> 1700000000 +0000\n\nknown root\n',
    })
    git(remote, ['update-ref', 'refs/heads/juan-fernandez/known-tree', known])
    git(checkout, ['fetch', 'origin', 'refs/heads/juan-fernandez/known-tree'])

    assert.deepStrictEqual(new Set(getCommitsRevList([known], [headSha])), new Set([headSha, tree]))
  })

  it('reads the current checkout when successive jobs share a persistent Git cache', () => {
    const secondCheckout = path.join(directory, 'second-checkout')
    git(directory, ['clone', '--no-checkout', pathToFileURL(remote).href, secondCheckout])
    git(secondCheckout, ['symbolic-ref', 'HEAD', 'refs/heads/juan-fernandez/cache-new'])
    git(secondCheckout, ['update-ref', 'HEAD', headSha])
    git(secondCheckout, ['config', 'remote.origin.url', 'https://example.com/current.git'])
    const repo = path.resolve(__dirname, '../../../../..')
    const cacheDirectory = path.join(directory, 'shared-git-cache')
    const script = `
      process.env.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_ENABLED = 'true'
      process.env.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_DIR = process.argv[2]
      const path = require('node:path')
      const config = require(path.join(process.argv[1], 'packages/dd-trace/src/config'))()
      if (!config.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_ENABLED ||
          config.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_DIR !== process.argv[2]) {
        throw new Error('Expected the shared experimental Git cache to be enabled')
      }
      const { cachedExec } = require(path.join(process.argv[1], 'packages/dd-trace/src/plugins/util/git-cache'))
      const { getGitMetadata, getGitInformationDiscrepancy, getRepositoryRoot } =
        require(path.join(process.argv[1], 'packages/dd-trace/src/plugins/util/git'))
      process.stdout.write(JSON.stringify({
        cachedHead: cachedExec('git', ['rev-parse', 'HEAD']).toString().trim(),
        metadata: getGitMetadata({}),
        discrepancy: getGitInformationDiscrepancy(),
        root: getRepositoryRoot(),
      }))
    `
    /** @param {string} cwd */
    const read = cwd => JSON.parse(execFileSync(process.execPath,
      ['-e', script, repo, cacheDirectory], { cwd, stdio: 'pipe' }))
    const first = read(checkout)
    const second = read(secondCheckout)
    assert.notStrictEqual(second.cachedHead, first.cachedHead)
    assert.strictEqual(second.cachedHead, headSha)
    assert.notStrictEqual(first.metadata[GIT_COMMIT_SHA], headSha)
    assertObjectContains(second.metadata, {
      [GIT_COMMIT_SHA]: headSha,
      [GIT_BRANCH]: 'juan-fernandez/cache-new',
      [GIT_REPOSITORY_URL]: 'https://example.com/current.git',
      [GIT_COMMIT_MESSAGE]: 'PR head DD_abc123\n',
      [GIT_COMMIT_AUTHOR_NAME]: 'PR Author',
      [GIT_COMMIT_COMMITTER_NAME]: 'PR Committer',
    })
    assert.deepStrictEqual(second.discrepancy, {
      gitRepositoryUrl: 'https://example.com/current.git', gitCommitSHA: headSha,
    })
    assert.strictEqual(second.root, git(secondCheckout, ['rev-parse', '--show-toplevel']))
  })

  it('fetches head metadata without its ancestors or changing the checkout', () => {
    const originalHead = git(checkout, ['rev-parse', 'HEAD'])
    const originalRefs = git(checkout, ['show-ref'])
    const fetchHeadPath = path.join(checkout, '.git', 'FETCH_HEAD')
    fs.writeFileSync(fetchHeadPath, 'unchanged\n')

    const metadata = getGitMetadata({ headCommitSha: headSha })

    assertObjectContains(metadata, {
      [GIT_COMMIT_HEAD_MESSAGE]: 'PR head DD_abc123\n',
      [GIT_COMMIT_HEAD_AUTHOR_NAME]: 'PR Author',
      [GIT_COMMIT_HEAD_AUTHOR_EMAIL]: 'pr-author@example.com',
      [GIT_COMMIT_HEAD_COMMITTER_NAME]: 'PR Committer',
      [GIT_COMMIT_HEAD_COMMITTER_EMAIL]: 'pr-committer@example.com',
    })
    assert.strictEqual(new Date(metadata[GIT_COMMIT_HEAD_AUTHOR_DATE]).toISOString(), '2023-11-14T22:13:21.000Z')
    assert.strictEqual(new Date(metadata[GIT_COMMIT_HEAD_COMMITTER_DATE]).toISOString(), '2023-11-14T22:13:22.000Z')
    assert.strictEqual(git(checkout, ['rev-list', '--count', headSha]), '1')
    assert.strictEqual(git(checkout, ['rev-parse', 'HEAD']), originalHead)
    assert.strictEqual(git(checkout, ['show-ref']), originalRefs)
    assert.strictEqual(fs.readFileSync(fetchHeadPath, 'utf8'), 'unchanged\n')
  })

  it('preserves available head history', () => {
    git(checkout, ['fetch', '--depth=2', 'origin', headSha])

    const metadata = getGitMetadata({ headCommitSha: headSha })

    assert.strictEqual(metadata[GIT_COMMIT_HEAD_AUTHOR_NAME], 'PR Author')
    assert.strictEqual(git(checkout, ['rev-list', '--count', headSha]), '2')
  })

  it('recovers head metadata when a shallow lock prevents fetching at depth 1', () => {
    fs.writeFileSync(path.join(checkout, '.git', 'shallow.lock'), 'held\n')
    const execute = (command, flags, options) => cachedExecSpy(command, flags, {
      ...options,
      env: { ...process.env, ...options?.env, GIT_NO_LAZY_FETCH: '1' },
    })
    const { getGitMetadata } = proxyquire('../../../src/plugins/util/git', {
      './git-cache': { cachedExec: execute },
      'node:child_process': { execFileSync: execute },
    })

    const metadata = getGitMetadata({ headCommitSha: headSha })

    assert.strictEqual(metadata[GIT_COMMIT_HEAD_MESSAGE], 'PR head DD_abc123\n')
    assert.strictEqual(metadata[GIT_COMMIT_HEAD_AUTHOR_NAME], 'PR Author')
  })

  it('retries the original fetch when the bounded fetch leaves head metadata unreadable', () => {
    let failedHeadRead = false
    const execute = (command, flags, options) => {
      if (flags[0] === 'show' && flags.at(-1) === headSha && !failedHeadRead) {
        failedHeadRead = true
        throw new Error('Head metadata is temporarily unavailable')
      }
      return cachedExecSpy(command, flags, options)
    }
    const { getGitMetadata } = proxyquire('../../../src/plugins/util/git', {
      './git-cache': { cachedExec: execute },
      'node:child_process': { execFileSync: execute },
    })

    const metadata = getGitMetadata({ headCommitSha: headSha })

    assert.strictEqual(metadata[GIT_COMMIT_HEAD_MESSAGE], 'PR head DD_abc123\n')
    const fetches = cachedExecSpy.getCalls().filter(call => call.args[1][0] === 'fetch')
    assert.strictEqual(fetches.length, 2)
    assert.ok(fetches[0].args[1].includes('--depth=1'))
    assert.ok(!fetches[1].args[1].includes('--depth=1'))
  })

  for (const operation of ['metadata', 'diff']) {
    it(`continues after timed-out ${operation} recovery and can retry later`, () => {
      const fetchOptions = []
      const execute = (command, flags, options) => {
        if (flags[0] === 'fetch') {
          fetchOptions.push(options)
          throw Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' })
        }
        return cachedExecSpy(command, flags, options)
      }
      const gitUtils = proxyquire('../../../src/plugins/util/git', {
        './git-cache': { cachedExec: execute },
        'node:child_process': { execFileSync: execute },
      })

      if (operation === 'metadata') {
        const metadata = gitUtils.getGitMetadata({ headCommitSha: headSha })
        assert.strictEqual(metadata[GIT_COMMIT_HEAD_MESSAGE], undefined)
        assert.strictEqual(metadata[GIT_COMMIT_SHA], git(checkout, ['rev-parse', 'HEAD']))
        assert.strictEqual(fetchOptions.length, 2)
        assert.strictEqual(getGitMetadata({ headCommitSha: headSha })[GIT_COMMIT_HEAD_AUTHOR_NAME], 'PR Author')
      } else {
        assert.strictEqual(gitUtils.getGitDiff(baseSha, headSha), '')
        assert.strictEqual(fetchOptions.length, 4)
        assert.match(getGitDiff(baseSha, headSha), /\+head/)
      }
      for (const options of fetchOptions) {
        assert.strictEqual(options.timeout, 5000)
      }
    })
  }

  for (const missingObject of ['head', 'parent']) {
    for (const legacyGit of [false, true]) {
      const suffix = legacyGit ? ' without GIT_NO_LAZY_FETCH support' : ''
      it(`does not lazily fetch a missing ${missingObject} after timed-out metadata recovery${suffix}`, () => {
        // Even failed filtered fetches configure the remote as a promisor.
        git(checkout, ['config', 'remote.origin.promisor', 'true'])
        git(checkout, ['config', 'remote.origin.partialclonefilter', 'blob:none'])
        let fetches = 0
        const execute = (command, flags, options) => {
          if (flags[0] === 'fetch') {
            fetches++
            if (missingObject === 'parent' && fetches === 1) {
              const object = execFileSync('git', ['cat-file', 'commit', headSha], { cwd: remote, stdio: 'pipe' })
              git(checkout, ['hash-object', '-t', 'commit', '-w', '--stdin'], { input: object })
              return ''
            }
            throw Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' })
          }
          if (legacyGit) {
            options = { ...options, env: { ...process.env, ...options?.env, GIT_NO_LAZY_FETCH: '0' } }
          }
          return cachedExecSpy(command, flags, options)
        }
        const gitUtils = proxyquire('../../../src/plugins/util/git', {
          './git-cache': { cachedExec: execute },
          'node:child_process': { execFileSync: execute },
        })

        const metadata = gitUtils.getGitMetadata({ headCommitSha: headSha })

        assert.strictEqual(metadata[GIT_COMMIT_HEAD_MESSAGE], undefined)
        assert.strictEqual(metadata[GIT_COMMIT_SHA], git(checkout, ['rev-parse', 'HEAD']))
        assert.strictEqual(fetches, 2)
        const commits = git(checkout, ['cat-file', '--batch-all-objects', '--batch-check=%(objecttype)'])
          .split('\n').filter(type => type === 'commit')
        assert.strictEqual(commits.length, missingObject === 'head' ? 1 : 2)
        assert.strictEqual(getGitMetadata({ headCommitSha: headSha })[GIT_COMMIT_HEAD_AUTHOR_NAME], 'PR Author')
      })
    }
  }

  it('prepares the known diff base before the remote becomes unavailable', () => {
    git(remote, ['config', 'uploadpack.allowFilter', 'false'])

    const metadata = getGitMetadata({ headCommitSha: headSha, pullRequestBaseBranchSha: baseSha })
    git(checkout, ['remote', 'set-url', 'origin', path.join(directory, 'unavailable.git')])
    const diff = getGitDiff(baseSha, headSha)

    assert.strictEqual(metadata[GIT_COMMIT_HEAD_MESSAGE], 'PR head DD_abc123\n')
    assert.match(diff, /-root/)
    assert.match(diff, /\+head/)
  })

  it('skips eager diff base fetch when impacted tests detection is disabled', () => {
    git(remote, ['config', 'uploadpack.allowFilter', 'false'])
    const gitUtils = proxyquire('../../../src/plugins/util/git', {
      './git-cache': { cachedExec: cachedExecSpy },
      'node:child_process': { execFileSync: cachedExecSpy },
      '../../config': () => ({
        testOptimization: { DD_CIVISIBILITY_IMPACTED_TESTS_DETECTION_ENABLED: false },
      }),
    })

    const metadata = gitUtils.getGitMetadata({ headCommitSha: headSha, pullRequestBaseBranchSha: baseSha })

    assert.strictEqual(metadata[GIT_COMMIT_HEAD_MESSAGE], 'PR head DD_abc123\n')
    assert.strictEqual(gitUtils.hasLocalGitObject(baseSha, checkout), false)
  })

  it('fetches missing diff snapshots without relying on metadata extraction', () => {
    git(remote, ['config', 'uploadpack.allowFilter', 'false'])

    const diff = getGitDiff(baseSha, headSha)

    assert.match(diff, /-root/)
    assert.match(diff, /\+head/)
  })

  for (const { snapshot, branch, includeTarget, cachedShallow } of [
    { snapshot: 'base', branch: 'head', includeTarget: true },
    { snapshot: 'target', branch: 'base', includeTarget: true },
    { snapshot: 'base and target', branch: 'root', includeTarget: true },
    { snapshot: 'base for a working-tree diff', branch: 'head', includeTarget: false },
    { snapshot: 'target with a stale cached depth', branch: 'base', includeTarget: true, cachedShallow: true },
  ]) {
    it(`preserves a full single-branch clone when fetching the missing ${snapshot}`, () => {
      const diffBase = git(remote, ['rev-parse', 'refs/heads/juan-fernandez/merge^1'])
      git(remote, ['update-ref', 'refs/heads/juan-fernandez/base', diffBase])
      git(remote, ['update-ref', 'refs/heads/juan-fernandez/root', baseSha])
      fs.rmSync(checkout, { recursive: true, force: true })
      git(directory, [
        'clone', '--single-branch', '--branch', `juan-fernandez/${branch}`,
        pathToFileURL(remote).href, checkout,
      ])
      const originalHead = git(checkout, ['rev-parse', 'HEAD'])
      const originalRefs = git(checkout, ['show-ref'])
      assert.strictEqual(git(checkout, ['rev-parse', '--is-shallow-repository']), 'false')
      if (cachedShallow) {
        getGitDiff = proxyquire('../../../src/plugins/util/git', {
          './git-cache': {
            cachedExec: (command, flags, options) => flags[1] === '--is-shallow-repository'
              ? 'true'
              : cachedExecSpy(command, flags, options),
          },
          'node:child_process': { execFileSync: cachedExecSpy },
        }).getGitDiff
      }

      const diff = getGitDiff(diffBase, includeTarget ? headSha : undefined)

      assert.match(diff, /-root/)
      assert.match(diff, /\+head/)
      assert.strictEqual(git(checkout, ['rev-parse', '--is-shallow-repository']), 'false')
      assert.strictEqual(git(checkout, ['rev-list', '--count', diffBase]), '2')
      assert.strictEqual(git(checkout, ['rev-list', '--count', headSha]), '2')
      assert.strictEqual(git(checkout, ['rev-parse', 'HEAD']), originalHead)
      assert.strictEqual(git(checkout, ['show-ref']), originalRefs)
    })
  }

  for (const partial of [false, true]) {
    for (const missingObject of ['head', 'tree']) {
      const clone = partial ? 'partial' : 'single-branch'
      it(`recovers a missing ${missingObject} in a non-shallow ${clone} clone after a failed fetch`, () => {
        git(remote, ['update-ref', 'refs/heads/juan-fernandez/root', baseSha])
        fs.rmSync(checkout, { recursive: true, force: true })
        git(directory, [
          'clone', '--single-branch', '--no-checkout', ...(partial ? ['--filter=blob:none'] : []),
          '--branch', 'juan-fernandez/root', pathToFileURL(remote).href, checkout,
        ])
        if (missingObject === 'tree') {
          const object = execFileSync('git', ['cat-file', 'commit', headSha], { cwd: remote, stdio: 'pipe' })
          git(checkout, ['hash-object', '-t', 'commit', '-w', '--stdin'], { input: object })
        }
        const originalHead = git(checkout, ['rev-parse', 'HEAD'])
        const originalRefs = git(checkout, ['show-ref'])
        const fetchHeadPath = path.join(checkout, '.git', 'FETCH_HEAD')
        fs.writeFileSync(fetchHeadPath, 'unchanged\n')
        const fetchOptions = []
        const execute = (command, flags, options) => {
          if (flags[0] === 'fetch') {
            assert.ok(!flags.includes('--depth=1'))
            fetchOptions.push(options)
            throw Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' })
          }
          return cachedExecSpy(command, flags, options)
        }
        const gitUtils = proxyquire('../../../src/plugins/util/git', {
          './git-cache': { cachedExec: execute },
          'node:child_process': { execFileSync: execute },
        })

        const unavailable = gitUtils.getGitMetadata({ headCommitSha: headSha })

        assert.strictEqual(unavailable[GIT_COMMIT_HEAD_MESSAGE], undefined)
        assert.strictEqual(unavailable[GIT_COMMIT_SHA], originalHead)
        assert.strictEqual(fetchOptions.length, 1)
        assert.strictEqual(fetchOptions[0].timeout, 5000)
        const metadata = getGitMetadata({ headCommitSha: headSha })
        assert.strictEqual(metadata[GIT_COMMIT_HEAD_MESSAGE], 'PR head DD_abc123\n')
        assert.strictEqual(metadata[GIT_COMMIT_HEAD_AUTHOR_NAME], 'PR Author')
        assert.strictEqual(metadata[GIT_COMMIT_HEAD_COMMITTER_EMAIL], 'pr-committer@example.com')
        const fetches = cachedExecSpy.getCalls().filter(call => call.args[1][0] === 'fetch')
        assert.strictEqual(fetches.length, 1)
        assert.ok(!fetches[0].args[1].includes('--depth=1'))
        assert.strictEqual(fetches[0].args[2].timeout, 5000)
        assert.strictEqual(git(checkout, ['rev-parse', '--is-shallow-repository']), 'false')
        assert.strictEqual(git(checkout, ['rev-list', '--count', headSha]), '2')
        assert.strictEqual(git(checkout, ['rev-parse', 'HEAD']), originalHead)
        assert.strictEqual(git(checkout, ['show-ref']), originalRefs)
        assert.strictEqual(fs.readFileSync(fetchHeadPath, 'utf8'), 'unchanged\n')
      })
    }
  }

  it('preserves existing base history while preparing a missing head for the diff', () => {
    git(remote, ['config', 'uploadpack.allowFilter', 'false'])
    git(remote, ['fast-import', '--quiet'], {
      input: `commit refs/heads/juan-fernandez/base
mark :5
committer Base <base@example.com> 1700000005 +0000
data 4
base
from ${baseSha}

commit refs/heads/juan-fernandez/base
committer Base <base@example.com> 1700000006 +0000
data 4
base
from :5

done
`,
    })
    const knownBase = git(remote, ['rev-parse', 'refs/heads/juan-fernandez/base'])
    git(checkout, ['fetch', '--depth=2', 'origin', knownBase])

    getGitMetadata({ headCommitSha: headSha, pullRequestBaseBranchSha: knownBase })
    git(checkout, ['remote', 'set-url', 'origin', path.join(directory, 'unavailable.git')])

    assert.strictEqual(git(checkout, ['rev-list', '--count', knownBase]), '2')
    assert.strictEqual(git(checkout, ['rev-list', '--count', headSha]), '1')
    assert.match(getGitDiff(knownBase, headSha), /\+head/)
  })

  for (const cachedShallow of [true, false]) {
    it(`uses the current shallow state for metadata when the Git cache contains ${cachedShallow}`, () => {
      const diffBase = git(remote, ['rev-parse', 'refs/heads/juan-fernandez/merge^1'])
      const repo = path.resolve(__dirname, '../../../../..')
      const script = `
        const fs = require('node:fs')
        const path = require('node:path')
        const { execFileSync } = require('node:child_process')
        const [repo, checkout, remoteUrl, headSha, diffBase, cacheDir, cachedShallow] = process.argv.slice(1)
        const options = { cwd: checkout, stdio: 'pipe' }
        if (cachedShallow === 'false') execFileSync('git', ['fetch', '--unshallow', 'origin'], options)
        const config = require(path.join(repo, 'packages/dd-trace/src/config'))()
        config.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_ENABLED = true
        config.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_DIR = cacheDir
        const { cachedExec } = require(path.join(repo, 'packages/dd-trace/src/plugins/util/git-cache'))
        const cachedState = cachedExec('git', ['rev-parse', '--is-shallow-repository'], options).toString().trim()
        process.chdir(path.dirname(checkout))
        fs.rmSync(checkout, { recursive: true, force: true })
        const shallow = cachedShallow === 'false'
        execFileSync('git', [
          'clone', '--no-checkout', '--single-branch', ...(shallow ? ['--depth=1'] : []),
          '--branch', shallow ? 'juan-fernandez/merge' : 'juan-fernandez/head', remoteUrl, checkout,
        ], { stdio: 'pipe' })
        process.chdir(checkout)
        const originalHead = execFileSync('git', ['rev-parse', 'HEAD'], options).toString()
        const originalRefs = execFileSync('git', ['show-ref'], options).toString()
        const { getGitMetadata, getGitDiff } = require(path.join(repo, 'packages/dd-trace/src/plugins/util/git'))
        const metadata = getGitMetadata({ headCommitSha: headSha, pullRequestBaseBranchSha: diffBase })
        const metadataShallowState = execFileSync('git', ['rev-parse', '--is-shallow-repository'], options)
          .toString().trim()
        const diff = getGitDiff(diffBase, headSha)
        process.stdout.write(JSON.stringify({
          cachedState, metadata, metadataShallowState, diff,
          finalShallowState: execFileSync('git', ['rev-parse', '--is-shallow-repository'], options).toString().trim(),
          headCount: execFileSync('git', ['rev-list', '--count', headSha], options).toString().trim(),
          originalHead, originalRefs,
          finalHead: execFileSync('git', ['rev-parse', 'HEAD'], options).toString(),
          finalRefs: execFileSync('git', ['show-ref'], options).toString(),
        }))
      `
      const result = JSON.parse(execFileSync(process.execPath, [
        '-e', script, repo, checkout, pathToFileURL(remote).href, headSha, diffBase,
        path.join(directory, 'git-cache'), String(cachedShallow),
      ], { cwd: checkout, stdio: 'pipe' }))

      assert.strictEqual(result.cachedState, String(cachedShallow))
      assert.strictEqual(result.metadataShallowState, String(!cachedShallow))
      assert.strictEqual(result.finalShallowState, String(!cachedShallow))
      assert.strictEqual(result.metadata[GIT_COMMIT_HEAD_MESSAGE], 'PR head DD_abc123\n')
      assert.strictEqual(result.headCount, cachedShallow ? '2' : '1')
      assert.match(result.diff, /-root/)
      assert.match(result.diff, /\+head/)
      assert.strictEqual(result.finalHead, result.originalHead)
      assert.strictEqual(result.finalRefs, result.originalRefs)
    })
  }

  it('does not use a cached missing-object probe to shorten subsequently fetched head history', () => {
    const repo = path.resolve(__dirname, '../../../../..')
    const script = `
      const path = require('node:path')
      const { execFileSync } = require('node:child_process')
      const [repo, headSha, cacheDir] = process.argv.slice(1)
      const config = require(path.join(repo, 'packages/dd-trace/src/config'))()
      config.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_ENABLED = true
      config.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_DIR = cacheDir
      const { cachedExec } = require(path.join(repo, 'packages/dd-trace/src/plugins/util/git-cache'))
      try { cachedExec('git', ['cat-file', '-e', headSha]) } catch {}
      execFileSync('git', ['fetch', '--depth=2', 'origin', headSha], { stdio: 'pipe' })
      const { getGitMetadata } = require(path.join(repo, 'packages/dd-trace/src/plugins/util/git'))
      process.stdout.write(JSON.stringify(getGitMetadata({ headCommitSha: headSha })))
    `

    const metadata = JSON.parse(execFileSync(process.execPath, [
      '-e', script, repo, headSha, path.join(directory, 'git-cache'),
    ], { cwd: checkout, stdio: 'pipe' }))

    assert.strictEqual(metadata[GIT_COMMIT_HEAD_MESSAGE], 'PR head DD_abc123\n')
    assert.strictEqual(git(checkout, ['rev-list', '--count', headSha]), '2')
  })

  for (const { depth, recent } of [
    { depth: 1, recent: false }, { depth: 2, recent: false }, { depth: null, recent: false },
    { depth: 1, recent: true }, { depth: 2, recent: true }, { depth: null, recent: true },
  ]) {
    const clone = depth === null ? 'non-shallow single-branch' : 'depth-' + depth
    for (const remoteName of ['origin', 'upstream']) {
      const age = recent ? 'recent' : 'old'
      it(`recovers an unrelated ${age} selected commit from a ${clone} checkout with remote ${remoteName}`, () => {
        const tree = git(remote, ['rev-parse', headSha + '^{tree}'])
        const timestamp = Math.floor(Date.now() / 1000)
        const parent = recent && git(remote, ['hash-object', '-w', '-t', 'commit', '--stdin'], {
          input: [
            `tree ${tree}`,
            `author Test <test@example.com> ${timestamp - 60} +0000`,
            `committer Test <test@example.com> ${timestamp - 60} +0000`,
            '', 'parent', '',
          ].join('\n'),
        })
        const selectedTime = recent ? timestamp - 30 : 1
        const selected = git(remote, ['hash-object', '-w', '-t', 'commit', '--stdin'], {
          input: [
            `tree ${tree}`,
            ...(parent ? [`parent ${parent}`] : []),
            `author Test <test@example.com> ${selectedTime} +0000`,
            `committer Test <test@example.com> ${selectedTime} +0000`,
            '', 'unrelated', '',
          ].join('\n'),
        })
        git(remote, ['update-ref', 'refs/heads/juan-fernandez/unrelated', selected])
        const root = git(remote, ['hash-object', '-w', '-t', 'commit', '--stdin'], {
          input: `tree ${tree}
author Test <test@example.com> ${timestamp} +0000
committer Test <test@example.com> ${timestamp} +0000

root
`,
        })
        const current = git(remote, ['hash-object', '-w', '-t', 'commit', '--stdin'], {
          input: `tree ${tree}
parent ${root}
author Test <test@example.com> ${timestamp} +0000
committer Test <test@example.com> ${timestamp} +0000

current
`,
        })
        git(remote, ['update-ref', 'refs/heads/juan-fernandez/current', current])
        fs.rmSync(checkout, { recursive: true, force: true })
        git(directory, [
          'clone', '--origin', remoteName, '--single-branch', ...(depth === null ? [] : ['--depth=' + depth]),
          '--no-checkout', '--branch', 'juan-fernandez/current',
          pathToFileURL(remote).href, checkout,
        ])
        const originalHead = git(checkout, ['rev-parse', 'HEAD'])
        const originalHistory = git(checkout, ['rev-list', '--count', 'HEAD'])
        assert.deepStrictEqual(getLatestCommits(selected), [])

        if (depth === null) fetchSelectedCommit(selected, false)
        else unshallowSelectedRepository(false, selected)

        const expected = parent ? [selected, parent] : [selected]
        assert.deepStrictEqual(getLatestCommits(selected), expected)
        const objects = getCommitsRevList([], expected)
        assert.ok(!objects.includes(originalHead))
        if (parent) assert.ok(objects.includes(parent))
        assert.strictEqual(git(checkout, ['rev-parse', 'HEAD']), originalHead)
        assert.strictEqual(git(checkout, ['rev-list', '--count', 'HEAD']), originalHistory)
        assert.strictEqual(git(checkout, ['rev-parse', '--is-shallow-repository']), String(depth !== null))
      })
    }
  }

  it('discovers a selected commit after a cached miss and shallow fetch', () => {
    const repo = path.resolve(__dirname, '../../../../..')
    const script = `
      const assert = require('node:assert/strict')
      const path = require('node:path')
      const { execFileSync } = require('node:child_process')
      const [repo, sha, cacheDir] = process.argv.slice(1)
      const config = require(path.join(repo, 'packages/dd-trace/src/config'))()
      config.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_ENABLED = true
      config.DD_EXPERIMENTAL_TEST_OPT_GIT_CACHE_DIR = cacheDir
      const { getLatestCommits, getCommitsRevList } = require(path.join(repo, 'packages/dd-trace/src/plugins/util/git'))
      assert.deepStrictEqual(getLatestCommits(sha), [])
      assert.strictEqual(getCommitsRevList([], [sha]), null)
      execFileSync('git', ['fetch', '--depth=1', 'origin', sha], { stdio: 'pipe' })
      assert.strictEqual(getLatestCommits(sha)[0], sha)
      assert.ok(getCommitsRevList([], [sha]).includes(sha))
    `
    execFileSync(process.execPath, [
      '-e', script, repo, headSha, path.join(directory, 'git-cache'),
    ], { cwd: checkout, stdio: 'pipe' })
  })

  for (const legacyGit of [false, true]) {
    const suffix = legacyGit ? ' without GIT_NO_LAZY_FETCH support' : ''
    it(`keeps selected history discovery local in a promisor clone${suffix}`, () => {
      git(checkout, ['config', 'remote.origin.promisor', 'true'])
      git(checkout, ['config', 'remote.origin.partialclonefilter', 'blob:none'])
      const originalHead = git(checkout, ['rev-parse', 'HEAD'])
      const gitUtils = getGitUtils(legacyGit)

      assert.deepStrictEqual(gitUtils.getLatestCommits(headSha), [])
      const objects = git(checkout, ['cat-file', '--batch-all-objects', '--batch-check=%(objecttype)'])
      assert.strictEqual(objects.split('\n').filter(type => type === 'commit').length, 1)
      assert.strictEqual(git(checkout, ['rev-parse', 'HEAD']), originalHead)

      gitUtils.fetchHeadCommitSha(headSha, true)
      assert.deepStrictEqual(gitUtils.getLatestCommits(headSha), [headSha])
    })
  }

  for (const recent of [false, true]) {
    for (const recoveryEnabled of [false, true]) {
      it(`hydrates promised trees for Git upload (recent=${recent}, recovery=${recoveryEnabled})`, async () => {
        const headTree = git(remote, ['rev-parse', headSha + '^{tree}'])
        const baseTree = git(remote, ['rev-parse', baseSha + '^{tree}'])
        let selected = headSha
        let parent = baseSha
        if (recent) {
          const now = Math.floor(Date.now() / 1000)
          parent = git(remote, ['hash-object', '-w', '-t', 'commit', '--stdin'], {
            input: `tree ${baseTree}\nauthor Test <test@example.com> ${now - 60} +0000\n` +
              `committer Test <test@example.com> ${now - 60} +0000\n\nrecent parent\n`,
          })
          selected = git(remote, ['hash-object', '-w', '-t', 'commit', '--stdin'], {
            input: `tree ${headTree}\nparent ${parent}\nauthor Test <test@example.com> ${now} +0000\n` +
              `committer Test <test@example.com> ${now} +0000\n\nrecent selection\n`,
          })
          git(remote, ['update-ref', 'refs/heads/juan-fernandez/head', selected])
        }
        fs.rmSync(checkout, { recursive: true, force: true })
        git(directory, ['clone', '--filter=tree:0', '--no-checkout', '--single-branch', '--branch',
          'juan-fernandez/head', pathToFileURL(remote).href, checkout])
        if (recent) git(checkout, ['cat-file', '-p', headTree])
        const before = listGitObjects()
        assert.ok(!before.includes(baseTree + ' tree'))
        const gitUtils = getGitUtils(false)
        let verifiedPack
        const requests = sinon.stub().callsFake((data, options, callback) => {
          if (options.path.endsWith('/packfile')) {
            const index = fs.readdirSync(directory).find(name => name.endsWith('.idx'))
            assert.ok(index)
            verifiedPack = git(checkout, ['verify-pack', '-v', path.join(directory, index)])
          }
          callback(null, options.path.endsWith('/search_commits') ? JSON.stringify({ data: [] }) : '', 200)
        })
        const { sendGitMetadata } = proxyquire('../../../src/ci-visibility/exporters/git/git_metadata', {
          '../../../plugins/util/git': gitUtils,
          '../../../config': () => ({
            DD_API_KEY: 'test-api-key',
            testOptimization: { DD_CIVISIBILITY_GIT_UNSHALLOW_ENABLED: recoveryEnabled },
          }),
          '../../../exporters/common/request': requests,
        })
        cachedExecSpy.resetHistory()
        const error = await new Promise(resolve => {
          sendGitMetadata(new URL('https://api.test.com'), { isEvpProxy: false },
            'https://example.com/checkout.git', resolve, selected)
        })

        assert.strictEqual(git(checkout, ['rev-parse', 'HEAD']), selected)
        if (recoveryEnabled) {
          assert.strictEqual(error, null)
          sinon.assert.calledTwice(requests)
          assert.ok(verifiedPack)
          assert.match(verifiedPack, new RegExp('^' + selected + ' commit', 'm'))
          assert.match(verifiedPack, new RegExp('^' + headTree + ' tree', 'm'))
          if (recent) {
            assert.match(verifiedPack, new RegExp('^' + parent + ' commit', 'm'))
            assert.match(verifiedPack, new RegExp('^' + baseTree + ' tree', 'm'))
          }
          assert.doesNotMatch(verifiedPack, /^[0-9a-f]+ blob /m)
          assert.strictEqual(
            fs.readdirSync(directory).some(name => name.endsWith('.idx') || name.endsWith('.pack')),
            false
          )
          const hydration = cachedExecSpy.getCalls().filter(call =>
            call.args[1][0] === 'rev-list' && call.args[1].includes('--objects') &&
            call.args[2]?.env?.GIT_ALLOW_PROTOCOL !== '')
          assert.ok(hydration.length > 0)
          assert.ok(hydration.every(call => call.args[2].timeout > 0 && call.args[2].timeout <= 5000))
        } else {
          assert.match(error.message, /git rev-list failed/)
          sinon.assert.calledOnce(requests)
          assert.deepStrictEqual(listGitObjects(), before)
          assert.ok(cachedExecSpy.getCalls().every(call => call.args[1][0] !== 'fetch'))
        }
      })
    }

    for (const legacyGit of [false, true]) {
      it(`keeps object enumeration local in a treeless clone (recent=${recent}, legacyGit=${legacyGit})`, () => {
        let selected = headSha
        if (recent) {
          const tree = git(remote, ['rev-parse', headSha + '^{tree}'])
          const now = Math.floor(Date.now() / 1000)
          selected = git(remote, ['hash-object', '-w', '-t', 'commit', '--stdin'], {
            input: `tree ${tree}\nparent ${headSha}\nauthor Test <test@example.com> ${now} +0000\n` +
              `committer Test <test@example.com> ${now} +0000\n\nrecent selection\n`,
          })
          git(remote, ['update-ref', 'refs/heads/juan-fernandez/head', selected])
        }
        fs.rmSync(checkout, { recursive: true, force: true })
        git(directory, [
          'clone', '--depth=1', '--filter=tree:0', '--no-checkout', '--branch', 'juan-fernandez/head',
          pathToFileURL(remote).href, checkout,
        ])
        const gitUtils = getGitUtils(legacyGit)
        const before = listGitObjects()
        assert.deepStrictEqual(before, [selected + ' commit'])
        assert.deepStrictEqual(gitUtils.getLatestCommits(selected), [selected])

        assert.strictEqual(gitUtils.getCommitsRevList([], [selected]), null)

        assert.deepStrictEqual(listGitObjects(), before)
        assert.strictEqual(git(checkout, ['rev-parse', 'HEAD']), selected)
      })
    }
  }

  for (const missingObject of ['parent', 'tree']) {
    it(`recovers head metadata and its Test Management marker with a missing ${missingObject}`, (done) => {
      const commits = missingObject === 'parent' ? [headSha] : [headSha, baseSha]
      for (const sha of commits) {
        const object = execFileSync('git', ['cat-file', 'commit', sha], { cwd: remote, stdio: 'pipe' })
        git(checkout, ['hash-object', '-t', 'commit', '-w', '--stdin'], { input: object })
      }
      git(checkout, ['cat-file', '-e', headSha])
      assert.throws(() => git(checkout, ['show', '-s', '--format=%B', headSha]), { status: 128 })

      const metadata = getGitMetadata({ headCommitSha: headSha })

      assertObjectContains(metadata, {
        [GIT_COMMIT_HEAD_MESSAGE]: 'PR head DD_abc123\n',
        [GIT_COMMIT_HEAD_AUTHOR_NAME]: 'PR Author',
        [GIT_COMMIT_HEAD_AUTHOR_EMAIL]: 'pr-author@example.com',
        [GIT_COMMIT_HEAD_COMMITTER_NAME]: 'PR Committer',
        [GIT_COMMIT_HEAD_COMMITTER_EMAIL]: 'pr-committer@example.com',
      })

      const { getTestManagementTests } = proxyquire(
        '../../../src/ci-visibility/test-management/get-test-management-tests', {
          '../requests/fs-cache': { withCache: (key, fetch, callback) => fetch(null, callback) },
        })
      const scope = nock('http://localhost:8126')
        .post('/evp_proxy/v2/api/v2/test/libraries/test-management/tests', body =>
          body.data.attributes.sha === headSha &&
          body.data.attributes.commit_message === 'PR head DD_abc123\n')
        .reply(200, { data: { attributes: { modules: {} } } })

      getTestManagementTests({
        url: 'http://localhost:8126',
        isEvpProxy: true,
        evpProxyPrefix: '/evp_proxy/v2',
        repositoryUrl: 'https://example.com/repository',
        commitHeadSha: headSha,
        commitHeadMessage: metadata[GIT_COMMIT_HEAD_MESSAGE],
        commitMessage: metadata[GIT_COMMIT_MESSAGE],
        sha: metadata[GIT_COMMIT_SHA],
      }, err => {
        assert.ifError(err)
        assert.ok(scope.isDone())
        done()
      })
    })
  }

  it('can still retrieve a PR diff when the local shallow head has a missing base', () => {
    git(checkout, ['fetch', '--depth=1', 'origin', headSha])
    git(checkout, ['checkout', '--detach', headSha])
    assert.throws(() => git(checkout, ['cat-file', '-e', baseSha]), { status: 1 })

    const metadata = getGitMetadata({ headCommitSha: headSha })
    const diff = getGitDiff(baseSha, headSha)

    assert.strictEqual(metadata[GIT_COMMIT_HEAD_AUTHOR_NAME], 'PR Author')
    assert.match(diff, /diff --git a\/history\.txt b\/history\.txt/)
    assert.match(diff, /-root/)
    assert.match(diff, /\+head/)
  })

  for (const legacyGit of [false, true]) {
    const suffix = legacyGit ? ' without GIT_NO_LAZY_FETCH support' : ''
    it(`does not lazily fetch head history in a shallow partial clone${suffix}`, () => {
      fs.rmSync(checkout, { recursive: true, force: true })
      git(directory, [
        'clone', '--depth=1', '--filter=blob:none', '--no-checkout', '--branch', 'juan-fernandez/merge',
        pathToFileURL(remote).href, checkout,
      ])
      assert.strictEqual(git(checkout, ['config', '--get', 'remote.origin.promisor']), 'true')
      if (legacyGit) {
        // Simulate Git versions predating GIT_NO_LAZY_FETCH; the transport guard must still prevent lazy downloads.
        const execute = (command, flags, options) => cachedExecSpy(command, flags, {
          ...options,
          env: { ...process.env, ...options?.env, GIT_NO_LAZY_FETCH: '0' },
        })
        getGitMetadata = proxyquire('../../../src/plugins/util/git', {
          './git-cache': { cachedExec: execute },
          'node:child_process': { execFileSync: execute },
        }).getGitMetadata
      }

      const metadata = getGitMetadata({ headCommitSha: headSha })

      assert.strictEqual(metadata[GIT_COMMIT_HEAD_AUTHOR_NAME], 'PR Author')
      assert.strictEqual(git(checkout, ['rev-list', '--count', headSha]), '1')
      const fetchedCommits = git(checkout, ['cat-file', '--batch-all-objects', '--batch-check=%(objecttype)'])
        .split('\n').filter(type => type === 'commit')
      assert.strictEqual(fetchedCommits.length, 2)
    })
  }

  it('matches normalized clone.defaultRemoteName in detached multi-remote checkouts', async () => {
    git(checkout, ['remote', 'add', 'custom', pathToFileURL(remote).href])
    git(checkout, ['config', '--local', 'clone.defaultRemoteName', 'custom'])
    git(checkout, ['checkout', '--detach', 'HEAD'])

    const { getGitRemoteName, getGitRemoteNameAsync } = require('../../../src/plugins/util/git')
    assert.strictEqual(getGitRemoteName(checkout), 'custom')
    assert.strictEqual(await getGitRemoteNameAsync(checkout), 'custom')
  })

  it('preserves GIT_CONFIG_COUNT effective branch remote precedence over local config', async () => {
    const branch = 'juan-fernandez/merge'
    git(checkout, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
    git(checkout, ['remote', 'add', 'upstream', pathToFileURL(remote).href])
    git(checkout, ['config', '--local', `branch.${branch}.remote`, 'origin'])

    const previousCount = process.env.GIT_CONFIG_COUNT
    const previousKey = process.env.GIT_CONFIG_KEY_0
    const previousValue = process.env.GIT_CONFIG_VALUE_0
    try {
      process.env.GIT_CONFIG_COUNT = '1'
      process.env.GIT_CONFIG_KEY_0 = `branch.${branch}.remote`
      process.env.GIT_CONFIG_VALUE_0 = 'upstream'
      const { getGitRemoteName, getGitRemoteNameAsync } = require('../../../src/plugins/util/git')
      assert.strictEqual(getGitRemoteName(checkout), 'upstream')
      assert.strictEqual(await getGitRemoteNameAsync(checkout), 'upstream')
    } finally {
      if (previousCount === undefined) delete process.env.GIT_CONFIG_COUNT
      else process.env.GIT_CONFIG_COUNT = previousCount
      if (previousKey === undefined) delete process.env.GIT_CONFIG_KEY_0
      else process.env.GIT_CONFIG_KEY_0 = previousKey
      if (previousValue === undefined) delete process.env.GIT_CONFIG_VALUE_0
      else process.env.GIT_CONFIG_VALUE_0 = previousValue
    }
  })
})

describe('git telemetry and repository gating', () => {
  const {
    TELEMETRY_GIT_COMMAND,
    TELEMETRY_GIT_COMMAND_MS,
    TELEMETRY_GIT_COMMAND_ERRORS,
  } = require('../../../src/ci-visibility/telemetry')

  function createGitModule (overrides = {}) {
    const execStub = sinon.stub()
    const incrementCountMetric = sinon.spy()
    const distributionMetric = sinon.spy()
    const logError = sinon.spy()
    const logDebug = sinon.spy()
    const logWarn = sinon.spy()
    const { telemetry: telemetryOverrides, ...moduleOverrides } = overrides

    const gitUtils = proxyquire('../../../src/plugins/util/git', {
      'node:child_process': { execFileSync: execStub },
      './git-cache': { cachedExec: execStub },
      '../../log': { error: logError, debug: logDebug, warn: logWarn },
      '../../ci-visibility/telemetry': {
        incrementCountMetric,
        distributionMetric,
        TELEMETRY_GIT_COMMAND,
        TELEMETRY_GIT_COMMAND_MS,
        TELEMETRY_GIT_COMMAND_ERRORS,
        ...telemetryOverrides,
      },
      ...moduleOverrides,
    })

    return { gitUtils, execStub, incrementCountMetric, distributionMetric, logError, logDebug, logWarn }
  }

  it('does not count expected probe failures in getGitRemoteName and emits one command metric', () => {
    let monotonicTime = 100
    const { gitUtils, execStub, incrementCountMetric, distributionMetric, logError } = createGitModule({
      telemetry: { monotonicNow: () => monotonicTime },
    })
    const clock = sinon.useFakeTimers({ now: 1_000_000, toFake: ['Date'] })
    execStub.withArgs('git', ['symbolic-ref', '--quiet', 'HEAD'])
      .throws(Object.assign(new Error('detached HEAD'), { status: 1 }))
    execStub.withArgs('git', ['remote']).callsFake(() => {
      clock.tick(60_000)
      monotonicTime += 12
      return 'origin\n'
    })
    execStub.withArgs('git', ['config', '--local', '--get', 'clone.defaultRemoteName'])
      .throws(Object.assign(new Error('unset'), { status: 1 }))
    execStub.withArgs('git', ['config', '--local', '--get-regexp', String.raw`^branch\..*\.remote$`])
      .throws(Object.assign(new Error('unset'), { status: 1 }))

    try {
      assert.strictEqual(gitUtils.getGitRemoteName(), 'origin')

      sinon.assert.notCalled(logError)
      sinon.assert.calledOnceWithExactly(incrementCountMetric, TELEMETRY_GIT_COMMAND, { command: 'get_remote_name' })
      sinon.assert.calledOnceWithExactly(
        distributionMetric,
        TELEMETRY_GIT_COMMAND_MS,
        { command: 'get_remote_name' },
        12
      )
    } finally {
      clock.restore()
    }
  })

  it('records one get_remote_name error metric when git remote fails', () => {
    const { gitUtils, execStub, incrementCountMetric, distributionMetric, logError } = createGitModule()
    execStub.withArgs('git', ['symbolic-ref', '--quiet', 'HEAD'])
      .throws(Object.assign(new Error('detached HEAD'), { status: 1 }))
    execStub.withArgs('git', ['remote'])
      .throws(Object.assign(new Error('not a git repository'), { status: 128 }))

    assert.strictEqual(gitUtils.getGitRemoteName(), 'origin')

    sinon.assert.calledOnce(logError)
    sinon.assert.calledTwice(incrementCountMetric)
    sinon.assert.calledWithExactly(incrementCountMetric, TELEMETRY_GIT_COMMAND, { command: 'get_remote_name' })
    sinon.assert.calledWithExactly(incrementCountMetric, TELEMETRY_GIT_COMMAND_ERRORS, {
      command: 'get_remote_name',
      errorType: undefined,
      exitCode: 128,
    })
    sinon.assert.calledOnceWithMatch(distributionMetric, TELEMETRY_GIT_COMMAND_MS, { command: 'get_remote_name' })
  })

  it('short-circuits getGitMetadata without errors when outside a git repository', () => {
    const { gitUtils, execStub, incrementCountMetric, logError } = createGitModule()
    execStub.throws(Object.assign(new Error('not a git repository'), { status: 128 }))

    const metadata = gitUtils.getGitMetadata({
      commitSHA: 'a'.repeat(40),
      branch: 'HEAD',
      repositoryUrl: 'https://user:secret@github.com/org/repo.git',
      tag: 'v1.0.0',
      commitMessage: 'release',
      authorName: 'Author',
      authorEmail: 'author@example.com',
      ciWorkspacePath: '/workspace',
      headCommitSha: 'b'.repeat(40),
    })

    assert.deepStrictEqual(metadata, {
      [GIT_COMMIT_MESSAGE]: 'release',
      [GIT_COMMIT_SHA]: 'a'.repeat(40),
      [CI_WORKSPACE_PATH]: '/workspace',
      [GIT_REPOSITORY_URL]: 'https://github.com/org/repo.git',
      [GIT_COMMIT_AUTHOR_NAME]: 'Author',
      [GIT_COMMIT_AUTHOR_EMAIL]: 'author@example.com',
      [GIT_TAG]: 'v1.0.0',
    })
    sinon.assert.calledTwice(execStub)
    sinon.assert.calledWithMatch(execStub.firstCall, 'git', ['rev-parse', '--show-toplevel'])
    sinon.assert.calledWithMatch(execStub.secondCall, 'git', ['rev-parse', '--git-dir'])
    sinon.assert.notCalled(logError)
    sinon.assert.notCalled(incrementCountMetric)
  })

  it('short-circuits getGitInformationDiscrepancy and getRepositoryRoot cleanly outside a git repository', () => {
    const { gitUtils, execStub, incrementCountMetric, logError } = createGitModule()
    execStub.throws(Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT', errno: -2 }))

    assert.strictEqual(gitUtils.getRepositoryRoot('/workspace'), '')
    assert.strictEqual(gitUtils.hasGitRepository('/workspace'), false)
    assert.deepStrictEqual(gitUtils.getGitInformationDiscrepancy('/workspace'), {
      gitRepositoryUrl: '',
      gitCommitSHA: '',
    })

    sinon.assert.calledThrice(execStub)
    sinon.assert.notCalled(logError)
    sinon.assert.notCalled(incrementCountMetric)
  })

  it('records exitCode and errorType when getLatestCommits fails', () => {
    const { gitUtils, execStub, incrementCountMetric, logError } = createGitModule()
    execStub.throws(Object.assign(new Error('git log failed'), { code: 'ERR_GIT', status: 128 }))

    assert.deepStrictEqual(gitUtils.getLatestCommits(), [])

    sinon.assert.calledOnce(logError)
    sinon.assert.calledWithExactly(incrementCountMetric, TELEMETRY_GIT_COMMAND_ERRORS, {
      command: 'get_local_commits',
      errorType: 'ERR_GIT',
      exitCode: 128,
    })
  })

  it('records errno as exitCode when getLatestCommits fails without status', () => {
    const { gitUtils, execStub, incrementCountMetric } = createGitModule()
    execStub.throws(Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT', errno: -2 }))

    assert.deepStrictEqual(gitUtils.getLatestCommits(), [])

    sinon.assert.calledWithExactly(incrementCountMetric, TELEMETRY_GIT_COMMAND_ERRORS, {
      command: 'get_local_commits',
      errorType: 'ENOENT',
      exitCode: -2,
    })
  })

  it('does not emit pack_objects error metric when cwd fallback succeeds', () => {
    const { gitUtils, execStub, incrementCountMetric, logError } = createGitModule({
      os: { tmpdir: () => getFakeDirectory() },
      fs: { statSync: () => ({ isDirectory: () => true }) },
    })
    execStub.onCall(0).throws(Object.assign(new Error('EXDEV'), { status: 128 }))
    execStub.onCall(1).returns('abc123')

    const packFiles = gitUtils.generatePackFilesForCommits(['abc123'])

    assert.strictEqual(packFiles.length, 1)
    sinon.assert.notCalled(logError)
    sinon.assert.neverCalledWithMatch(incrementCountMetric, TELEMETRY_GIT_COMMAND_ERRORS)
  })

  it('emits one pack_objects error metric when both packfile locations fail', () => {
    const { gitUtils, execStub, incrementCountMetric, logError } = createGitModule({
      os: { tmpdir: () => getFakeDirectory() },
      fs: { statSync: () => ({ isDirectory: () => true }) },
    })
    execStub.onCall(0).throws(Object.assign(new Error('EXDEV'), { status: 1 }))
    execStub.onCall(1).throws(Object.assign(new Error('EACCES'), { code: 'EACCES', status: 128 }))

    assert.deepStrictEqual(gitUtils.generatePackFilesForCommits(['abc123']), [])

    sinon.assert.calledOnce(logError)
    sinon.assert.calledWithExactly(incrementCountMetric, TELEMETRY_GIT_COMMAND_ERRORS, {
      command: 'pack_objects',
      errorType: 'EACCES',
      exitCode: 128,
    })
    const errorCalls = incrementCountMetric.getCalls().filter(c => c.args[0] === TELEMETRY_GIT_COMMAND_ERRORS)
    assert.strictEqual(errorCalls.length, 1)
  })

  it('emits unshallow error metric only when all non-targeted fallbacks fail', () => {
    const { gitUtils, execStub, incrementCountMetric } = createGitModule()
    const setupUnshallow = () => {
      execStub.withArgs('git', ['version']).returns('git version 2.39.0')
      execStub.withArgs('git', ['symbolic-ref', '--quiet', 'HEAD']).returns('refs/heads/main')
      execStub.withArgs('git', ['remote']).returns('origin')
      execStub.withArgs('git', ['config', '--get', 'branch.main.remote']).returns('origin')
      execStub.withArgs('git', ['rev-parse', 'HEAD']).returns('a'.repeat(40))
      execStub.withArgs('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
        .returns('origin/main')
    }

    setupUnshallow()
    execStub.withArgs('git', sinon.match.array.startsWith(['fetch']))
      .onFirstCall().throws(Object.assign(new Error('head unpushed'), { status: 128 }))
      .onSecondCall().returns('')

    gitUtils.unshallowRepository(false)
    sinon.assert.neverCalledWithMatch(incrementCountMetric, TELEMETRY_GIT_COMMAND_ERRORS)

    execStub.reset()
    incrementCountMetric.resetHistory()
    setupUnshallow()
    execStub.withArgs('git', sinon.match.array.startsWith(['fetch']))
      .throws(Object.assign(new Error('remote unreachable'), { status: 128 }))

    gitUtils.unshallowRepository(false)
    const errorCalls = incrementCountMetric.getCalls().filter(c => c.args[0] === TELEMETRY_GIT_COMMAND_ERRORS)
    assert.strictEqual(errorCalls.length, 1)
    assert.deepStrictEqual(errorCalls[0].args[1], {
      command: 'unshallow',
      errorType: undefined,
      exitCode: 128,
    })
  })

  it('emits unshallow error metric only when targeted recovery fallback fails', () => {
    const selected = 'a'.repeat(40)
    let monotonicTime = 100
    const { gitUtils, execStub, incrementCountMetric, distributionMetric } = createGitModule({
      telemetry: { monotonicNow: () => monotonicTime },
    })
    const clock = sinon.useFakeTimers({ now: 1_000_000, toFake: ['Date'] })
    const setupTargeted = () => {
      execStub.withArgs('git', ['version']).returns('git version 2.39.0')
      execStub.withArgs('git', ['symbolic-ref', '--quiet', 'HEAD']).returns('refs/heads/main')
      execStub.withArgs('git', ['remote']).returns('origin')
      execStub.withArgs('git', ['config', '--get', 'branch.main.remote']).returns('origin')
      execStub.withArgs('git', ['rev-parse', 'HEAD']).returns('b'.repeat(40))
      execStub.withArgs('git', ['cat-file', '-e', selected]).throws(new Error('missing'))
    }

    try {
      setupTargeted()
      execStub.withArgs('git', sinon.match.array.startsWith(['fetch']))
        .onFirstCall().callsFake(() => {
          clock.tick(1000)
          monotonicTime += 1000
          throw Object.assign(new Error('outside window'), { status: 128 })
        })
        .onSecondCall().callsFake(() => {
          clock.tick(250)
          monotonicTime += 250
          return ''
        })

      gitUtils.unshallowRepository(false, selected)
      sinon.assert.neverCalledWithMatch(incrementCountMetric, TELEMETRY_GIT_COMMAND_ERRORS)
      sinon.assert.calledWithExactly(distributionMetric, TELEMETRY_GIT_COMMAND_MS, { command: 'unshallow' }, 1250)

      execStub.reset()
      incrementCountMetric.resetHistory()
      distributionMetric.resetHistory()
      setupTargeted()
      execStub.withArgs('git', sinon.match.array.startsWith(['fetch']))
        .onFirstCall().callsFake(() => {
          clock.tick(1000)
          monotonicTime += 1000
          throw Object.assign(new Error('outside window'), { status: 128 })
        })
        .onSecondCall().callsFake(() => {
          clock.tick(500)
          monotonicTime += 500
          throw Object.assign(new Error('depth=1 failed'), { code: 'ETIMEDOUT', status: 124 })
        })

      gitUtils.unshallowRepository(false, selected)
      const errorCalls = incrementCountMetric.getCalls().filter(c => c.args[0] === TELEMETRY_GIT_COMMAND_ERRORS)
      assert.strictEqual(errorCalls.length, 1)
      assert.deepStrictEqual(errorCalls[0].args[1], {
        command: 'unshallow',
        errorType: 'ETIMEDOUT',
        exitCode: 124,
      })
      sinon.assert.calledWithExactly(distributionMetric, TELEMETRY_GIT_COMMAND_MS, { command: 'unshallow' }, 1500)

      execStub.reset()
      incrementCountMetric.resetHistory()
      distributionMetric.resetHistory()
      setupTargeted()
      execStub.withArgs('git', ['cat-file', '-e', selected]).returns('')
      execStub.withArgs('git', sinon.match.array.startsWith(['fetch']))
        .throws(Object.assign(new Error('outside window'), { code: 'ERR_GIT', status: 128 }))

      gitUtils.unshallowRepository(false, selected)
      const skippedFallbackErrors = incrementCountMetric.getCalls()
        .filter(c => c.args[0] === TELEMETRY_GIT_COMMAND_ERRORS)
      assert.strictEqual(skippedFallbackErrors.length, 1)
      assert.deepStrictEqual(skippedFallbackErrors[0].args[1], {
        command: 'unshallow',
        errorType: 'ERR_GIT',
        exitCode: 128,
      })
      sinon.assert.calledWithExactly(distributionMetric, TELEMETRY_GIT_COMMAND_MS, { command: 'unshallow' }, 0)

      execStub.reset()
      incrementCountMetric.resetHistory()
      distributionMetric.resetHistory()
      setupTargeted()
      execStub.withArgs('git', sinon.match.array.startsWith(['fetch']))
        .callsFake(() => {
          clock.tick(5000)
          monotonicTime += 5000
          throw Object.assign(new Error('budget exhausted'), { code: 'ETIMEDOUT', status: 124 })
        })

      gitUtils.unshallowRepository(false, selected)
      const fetchCalls = execStub.getCalls()
        .filter(c => c.args[0] === 'git' && Array.isArray(c.args[1]) && c.args[1][0] === 'fetch')
      assert.strictEqual(fetchCalls.length, 1)
      const budgetExhaustedErrors = incrementCountMetric.getCalls()
        .filter(c => c.args[0] === TELEMETRY_GIT_COMMAND_ERRORS)
      assert.strictEqual(budgetExhaustedErrors.length, 1)
      assert.deepStrictEqual(budgetExhaustedErrors[0].args[1], {
        command: 'unshallow',
        errorType: 'ETIMEDOUT',
        exitCode: 124,
      })
      sinon.assert.calledWithExactly(distributionMetric, TELEMETRY_GIT_COMMAND_MS, { command: 'unshallow' }, 5000)
    } finally {
      clock.restore()
    }
  })

  it('emits fetch_head_commit_sha error metric only when the final retry fails', () => {
    const sha = 'a'.repeat(40)
    const { gitUtils, execStub, incrementCountMetric } = createGitModule()
    execStub.returns('')
    execStub.withArgs('git', ['remote']).returns('origin')
    execStub.withArgs('git', ['cat-file', '-e', sha]).throws(new Error('missing'))
    execStub.withArgs('git', sinon.match.array.startsWith(['fetch']))
      .onFirstCall().throws(Object.assign(new Error('shallow unsupported'), { status: 128 }))
      .onSecondCall().returns('')

    assert.strictEqual(gitUtils.fetchHeadCommitSha(sha), false)
    sinon.assert.neverCalledWithMatch(incrementCountMetric, TELEMETRY_GIT_COMMAND_ERRORS)

    execStub.reset()
    incrementCountMetric.resetHistory()
    execStub.returns('')
    execStub.withArgs('git', ['remote']).returns('origin')
    execStub.withArgs('git', ['cat-file', '-e', sha]).throws(new Error('missing'))
    execStub.withArgs('git', sinon.match.array.startsWith(['fetch']))
      .throws(Object.assign(new Error('remote unavailable'), { status: 128 }))

    assert.strictEqual(gitUtils.fetchHeadCommitSha(sha), false)
    const errorCalls = incrementCountMetric.getCalls().filter(c => c.args[0] === TELEMETRY_GIT_COMMAND_ERRORS)
    assert.strictEqual(errorCalls.length, 1)
    assert.deepStrictEqual(errorCalls[0].args[1], {
      command: 'fetch_head_commit_sha',
      errorType: undefined,
      exitCode: 128,
    })
  })

  for (const mode of ['bare', 'inside-git-dir']) {
    it(`reads metadata and discrepancy without errors in a readable repository without a worktree (${mode})`, () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), `dd-trace-git-${mode}-`))
      const originalCwd = process.cwd()
      const logError = sinon.spy()
      const incrementCountMetric = sinon.spy()
      const distributionMetric = sinon.spy()

      try {
        const repoPath = path.join(directory, mode === 'bare' ? 'repo.git' : 'checkout')
        const initFlags = mode === 'bare' ? ['init', '--bare', repoPath] : ['init', repoPath]
        execFileSync('git', initFlags, { stdio: 'pipe' })
        execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/org/repo.git'], {
          cwd: repoPath,
          stdio: 'pipe',
        })
        execFileSync('git', ['fast-import', '--quiet'], {
          cwd: repoPath,
          stdio: 'pipe',
          input: `commit refs/heads/main
mark :1
author Repo Author <author@example.com> 1700000000 +0000
committer Repo Committer <committer@example.com> 1700000001 +0000
data 11
bare commit
M 100644 inline README.md
data 5
hello
`,
        })
        execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: repoPath, stdio: 'pipe' })
        const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoPath, stdio: 'pipe' }).toString().trim()

        const targetCwd = mode === 'bare' ? repoPath : path.join(repoPath, '.git')
        process.chdir(targetCwd)

        const realGitUtils = proxyquire('../../../src/plugins/util/git', {
          '../../log': { error: logError, debug: sinon.spy(), warn: sinon.spy() },
          '../../ci-visibility/telemetry': {
            incrementCountMetric,
            distributionMetric,
            TELEMETRY_GIT_COMMAND,
            TELEMETRY_GIT_COMMAND_MS,
            TELEMETRY_GIT_COMMAND_ERRORS,
          },
        })

        assert.strictEqual(realGitUtils.getRepositoryRoot(), '')
        assert.strictEqual(realGitUtils.hasGitRepository(), true)

        const metadata = realGitUtils.getGitMetadata({})
        assert.strictEqual(metadata[GIT_COMMIT_SHA], commitSha)
        assert.strictEqual(metadata[GIT_BRANCH], 'main')
        assert.strictEqual(metadata[GIT_COMMIT_MESSAGE], 'bare commit\n')
        assert.strictEqual(metadata[GIT_COMMIT_AUTHOR_NAME], 'Repo Author')
        assert.strictEqual(metadata[GIT_COMMIT_AUTHOR_EMAIL], 'author@example.com')
        assert.strictEqual(metadata[GIT_COMMIT_COMMITTER_NAME], 'Repo Committer')
        assert.strictEqual(metadata[GIT_COMMIT_COMMITTER_EMAIL], 'committer@example.com')
        assert.strictEqual(metadata[GIT_REPOSITORY_URL], 'https://example.com/org/repo.git')
        assert.strictEqual(metadata[GIT_CHECKOUT_ROOT], undefined)
        assert.strictEqual(metadata[CI_WORKSPACE_PATH], '')

        assert.deepStrictEqual(realGitUtils.getGitInformationDiscrepancy(), {
          gitRepositoryUrl: 'https://example.com/org/repo.git',
          gitCommitSHA: commitSha,
        })

        sinon.assert.notCalled(logError)
        sinon.assert.neverCalledWithMatch(incrementCountMetric, TELEMETRY_GIT_COMMAND_ERRORS)
      } finally {
        process.chdir(originalCwd)
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })
  }

  it('preserves checkout identity metadata when HEAD commit message overflows execFileSync maxBuffer', () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-trace-git-large-msg-')))
    const originalCwd = process.cwd()
    const logError = sinon.spy()

    try {
      const workspacePath = path.join(directory, 'workspace')
      const repoPath = path.join(directory, 'custom-checkout')
      fs.mkdirSync(workspacePath, { recursive: true })
      execFileSync('git', ['init', '-b', 'main', repoPath], { stdio: 'pipe' })
      execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/org/repo.git'], {
        cwd: repoPath,
        stdio: 'pipe',
      })
      const largeMessage = `oversized commit\n\n${'x'.repeat(2 * 1024 * 1024)}`
      execFileSync('git', ['fast-import', '--quiet'], {
        cwd: repoPath,
        stdio: 'pipe',
        input: `commit refs/heads/main
mark :1
author Repo Author <author@example.com> 1700000000 +0000
committer Repo Committer <committer@example.com> 1700000001 +0000
data ${Buffer.byteLength(largeMessage)}
${largeMessage}
M 100644 inline README.md
data 5
hello
`,
      })
      execFileSync('git', ['reset', '--hard', '--quiet', 'HEAD'], { cwd: repoPath, stdio: 'pipe' })
      const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoPath, stdio: 'pipe' }).toString().trim()
      const expectedAuthorDate = execFileSync('git', ['show', '-s', '--format=%aI', 'HEAD'], {
        cwd: repoPath,
        stdio: 'pipe',
      }).toString().trim()
      const expectedCommitterDate = execFileSync('git', ['show', '-s', '--format=%cI', 'HEAD'], {
        cwd: repoPath,
        stdio: 'pipe',
      }).toString().trim()
      const expectedRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: repoPath,
        stdio: 'pipe',
      }).toString().trim()

      process.chdir(repoPath)

      const realGitUtils = proxyquire('../../../src/plugins/util/git', {
        '../../log': { error: logError, debug: sinon.spy(), warn: sinon.spy() },
      })

      const localMetadata = realGitUtils.getGitMetadata({})
      assert.strictEqual(localMetadata[GIT_COMMIT_SHA], commitSha)
      assert.strictEqual(localMetadata[GIT_BRANCH], 'main')
      assert.strictEqual(localMetadata[GIT_COMMIT_MESSAGE], '')
      assert.strictEqual(localMetadata[GIT_COMMIT_AUTHOR_NAME], 'Repo Author')
      assert.strictEqual(localMetadata[GIT_COMMIT_AUTHOR_EMAIL], 'author@example.com')
      assert.strictEqual(localMetadata[GIT_COMMIT_AUTHOR_DATE], expectedAuthorDate)
      assert.strictEqual(localMetadata[GIT_COMMIT_COMMITTER_NAME], 'Repo Committer')
      assert.strictEqual(localMetadata[GIT_COMMIT_COMMITTER_EMAIL], 'committer@example.com')
      assert.strictEqual(localMetadata[GIT_COMMIT_COMMITTER_DATE], expectedCommitterDate)
      assert.strictEqual(localMetadata[GIT_REPOSITORY_URL], 'https://example.com/org/repo.git')
      assert.strictEqual(localMetadata[GIT_CHECKOUT_ROOT], expectedRoot)
      sinon.assert.calledOnce(logError)
      assert.strictEqual(logError.firstCall.args[1].code, 'ENOBUFS')

      logError.resetHistory()
      const withCiMessage = realGitUtils.getGitMetadata({ commitMessage: 'ci message' })
      assert.strictEqual(withCiMessage[GIT_COMMIT_SHA], commitSha)
      assert.strictEqual(withCiMessage[GIT_COMMIT_MESSAGE], 'ci message')
      assert.strictEqual(withCiMessage[GIT_COMMIT_AUTHOR_NAME], 'Repo Author')
      assert.strictEqual(withCiMessage[GIT_COMMIT_COMMITTER_DATE], expectedCommitterDate)
      sinon.assert.notCalled(logError)

      const providerSha = 'a'.repeat(40)
      assert.notStrictEqual(providerSha, commitSha)
      const { getTestEnvironmentMetadata } = proxyquire('../../../src/plugins/util/test', {
        './ci': proxyquire('../../../src/plugins/util/ci', {
          '../../config/helper': {
            getEnvironmentVariables: () => ({
              GITHUB_ACTIONS: 'true',
              GITHUB_SHA: providerSha,
              GITHUB_REF: 'refs/heads/provider-branch',
              GITHUB_REPOSITORY: 'example/provider',
              GITHUB_SERVER_URL: 'https://github.com',
              GITHUB_WORKSPACE: workspacePath,
            }),
          },
        }),
        './git': realGitUtils,
        './user-provided-git': { getUserProviderGitMetadata: () => ({}) },
      })
      const envMetadata = getTestEnvironmentMetadata('mocha')
      assert.strictEqual(envMetadata[GIT_COMMIT_SHA], commitSha)
      assert.strictEqual(envMetadata[GIT_CHECKOUT_IS_CUSTOM], 'true')
      assert.strictEqual(envMetadata[GIT_COMMIT_AUTHOR_NAME], 'Repo Author')
      assert.strictEqual(envMetadata[GIT_COMMIT_COMMITTER_DATE], expectedCommitterDate)
    } finally {
      process.chdir(originalCwd)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('preserves PR head identity metadata without fetching when headCommitSha message overflows maxBuffer', () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-trace-git-large-pr-head-')))
    const originalCwd = process.cwd()
    const logError = sinon.spy()

    try {
      const repoPath = path.join(directory, 'repo')
      execFileSync('git', ['init', '-b', 'main', repoPath], { stdio: 'pipe' })
      execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/org/repo.git'], {
        cwd: repoPath,
        stdio: 'pipe',
      })
      const largeHeadMessage = `oversized PR head\n\n${'y'.repeat(2 * 1024 * 1024)}`
      execFileSync('git', ['fast-import', '--quiet'], {
        cwd: repoPath,
        stdio: 'pipe',
        input: `commit refs/heads/main
mark :1
author Base Author <base@example.com> 1700000000 +0000
committer Base Committer <base-committer@example.com> 1700000001 +0000
data 12
base commit
M 100644 inline README.md
data 5
base

commit refs/heads/pr-head
mark :2
author PR Author <pr-author@example.com> 1700000100 +0000
committer PR Committer <pr-committer@example.com> 1700000101 +0000
data ${Buffer.byteLength(largeHeadMessage)}
${largeHeadMessage}
from :1
M 100644 inline README.md
data 8
pr-head
`,
      })
      execFileSync('git', ['reset', '--hard', '--quiet', 'main'], { cwd: repoPath, stdio: 'pipe' })
      const prHeadSha = execFileSync('git', ['rev-parse', 'pr-head'], { cwd: repoPath, stdio: 'pipe' })
        .toString()
        .trim()
      const expectedAuthorDate = execFileSync('git', ['show', '-s', '--format=%aI', prHeadSha], {
        cwd: repoPath,
        stdio: 'pipe',
      }).toString().trim()
      const expectedCommitterDate = execFileSync('git', ['show', '-s', '--format=%cI', prHeadSha], {
        cwd: repoPath,
        stdio: 'pipe',
      }).toString().trim()

      process.chdir(repoPath)

      const execSpy = sinon.spy(execFileSync)
      const realGitUtils = proxyquire('../../../src/plugins/util/git', {
        'node:child_process': { execFileSync: execSpy },
        '../../log': { error: logError, debug: sinon.spy(), warn: sinon.spy() },
      })

      const metadata = realGitUtils.getGitMetadata({ headCommitSha: prHeadSha })
      assert.strictEqual(metadata[GIT_COMMIT_HEAD_AUTHOR_NAME], 'PR Author')
      assert.strictEqual(metadata[GIT_COMMIT_HEAD_AUTHOR_EMAIL], 'pr-author@example.com')
      assert.strictEqual(metadata[GIT_COMMIT_HEAD_AUTHOR_DATE], expectedAuthorDate)
      assert.strictEqual(metadata[GIT_COMMIT_HEAD_COMMITTER_NAME], 'PR Committer')
      assert.strictEqual(metadata[GIT_COMMIT_HEAD_COMMITTER_EMAIL], 'pr-committer@example.com')
      assert.strictEqual(metadata[GIT_COMMIT_HEAD_COMMITTER_DATE], expectedCommitterDate)
      assert.strictEqual(metadata[GIT_COMMIT_HEAD_MESSAGE], '')

      const fetchCalls = execSpy.getCalls().filter(call => call.args[1]?.[0] === 'fetch')
      assert.strictEqual(fetchCalls.length, 0)
      sinon.assert.calledOnce(logError)
      assert.strictEqual(logError.firstCall.args[1].code, 'ENOBUFS')
    } finally {
      process.chdir(originalCwd)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
