import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { format } from 'node:util'

import { afterEach, beforeEach, describe, it } from 'mocha'
import sinon from 'sinon'

import { decodeRecoveries } from './test-recovery-evidence.mjs'

const script = fileURLToPath(new URL('record-test-recoveries.mjs', import.meta.url))
const file = 'test/mocha.spec.js'
let run = 0
const zipReports = `
import sys
from pathlib import Path
from zipfile import ZipFile

for metadata in Path(sys.argv[1]).glob("*/junit-job.txt"):
    with ZipFile(metadata.with_name("artifact.zip"), "w") as archive:
        for entry in (metadata, metadata.with_name("test.xml")):
            archive.write(entry, entry.name)
            entry.unlink()
`

/**
 * @param {string} directory
 * @param {string} name
 * @param {string} matrix
 * @param {string[]} cases
 * @param {{ job?: string, node?: string, path?: string }} [options]
 */
function report (directory, name, matrix, cases, { job = 'unit', node = '22', path = file } = {}) {
  const artifact = join(directory, name)
  mkdirSync(artifact)
  writeFileSync(join(artifact, 'junit-job.txt'), `${job}\n${matrix}\n`)
  writeFileSync(join(artifact, 'test.xml'), `
    <testsuites>
      <properties><property name="node_version" value="${node}"/></properties>
      <testsuite file="${path}">
        ${cases.map(test => {
          const [name, status] = test.split(' ')
          return `<testcase name="${name}" classname="suite">${status ? `<${status}/>` : ''}</testcase>`
        }).join('\n')}
      </testsuite>
    </testsuites>`)
}

/**
 * @param {string} directory
 * @param {number} attempt
 */
async function runCollector (directory, attempt) {
  execFileSync('python3', ['-c', zipReports, directory])
  const argv = sinon.stub(process, 'argv').value([process.execPath, script, directory, '7', String(attempt)])
  const out = sinon.stub(console, 'log')
  try {
    await import(`./record-test-recoveries.mjs?fixture=${++run}`)
    const prefix = '::notice title=Test recoveries::'
    const annotations = out.args.map(args => format(...args))
      .filter(line => line.startsWith(prefix))
      .map(line => ({ message: line.slice(prefix.length) }))
    return decodeRecoveries(annotations)
  } finally {
    out.restore()
    argv.restore()
  }
}

describe('record test recoveries', () => {
  let directory

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dd-trace-test-recoveries-'))
  })

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it('compares matching test cases across attempts, matrix index changes, and upload retries', async () => {
    const matrix = '{"version":22,"os":"win"}'
    report(directory, 'junit-unit-0-attempt-1-check-run-11-failed', matrix, [
      'recovers failure', 'still-fails failure', 'now-skipped failure', 'missing failure',
      'different-node failure', 'ambiguous failure', 'ambiguous', 'already-passed',
    ], { path: String.raw`test\mocha.spec.js` })
    report(directory, 'junit-unit-1-attempt-2-check-run-21-failed', matrix, ['recovers error'])
    report(directory, 'junit-unit-1-attempt-3-check-run-31-passed', matrix, ['older-upload'])
    report(directory, 'junit-unit-1-attempt-3-check-run-31-passed-retry', '{"os":"win","version":22}', [
      'recovers', 'still-fails failure', 'now-skipped skipped', 'ambiguous', 'already-passed',
    ])
    report(directory, 'junit-stage-two-attempt-3-check-run-31-passed', matrix, ['different-node'], { node: '24' })
    report(directory, 'junit-unit-1-attempt-4-check-run-41-passed', matrix, ['missing'])

    const evidence = await runCollector(directory, 3)

    const recovered = { retryJobId: 31, file, suite: 'suite', name: 'recovers' }
    assert.deepStrictEqual(evidence, {
      runId: 7,
      attempt: 3,
      recoveries: [{ ...recovered, jobId: 11, attempt: 1 }, { ...recovered, jobId: 21, attempt: 2 }],
    })
  })

  it('does not compare different workflow jobs or matrix cells', async () => {
    report(directory, 'junit-unit-0-attempt-1-check-run-11-failed', '{"os":"win"}', ['recovers failure'])
    report(directory, 'junit-unit-0-attempt-2-check-run-21-passed', '{"os":"linux"}', ['recovers'])
    report(directory, 'junit-unit-1-attempt-2-check-run-22-passed', '{"os":"win"}', ['recovers'], { job: 'other' })

    assert.strictEqual(await runCollector(directory, 2), undefined)
  })

  it('rejects an earlier attempt with ambiguous check IDs', async () => {
    report(directory, 'junit-unit-attempt-1-check-run-11-failed', 'null', ['recovers failure'])
    report(directory, 'junit-unit-attempt-2-check-run-21-failed', 'null', ['recovers failure'])
    report(directory, 'junit-other-attempt-2-check-run-22-failed', 'null', ['recovers failure'])
    report(directory, 'junit-unit-attempt-3-check-run-31-passed', '', ['recovers'])
    const evidence = await runCollector(directory, 3)
    assert.deepStrictEqual(evidence?.recoveries, [
      { jobId: 11, retryJobId: 31, attempt: 1, file, suite: 'suite', name: 'recovers' },
    ])
  })

  it('rejects a retry whose other stage failed even if that archive is unreadable', async () => {
    report(directory, 'junit-unit-attempt-1-check-run-11-failed', 'null', ['recovers failure'])
    report(directory, 'junit-unit-attempt-2-check-run-21-passed', 'null', ['recovers'])
    mkdirSync(join(directory, 'junit-stage-two-attempt-2-check-run-21-failed'))

    assert.strictEqual(await runCollector(directory, 2), undefined)
  })

  it('keeps an invalid earlier archive out of the evidence', async () => {
    report(directory, 'junit-unit-attempt-2-check-run-21-passed', 'null', ['recovers'])
    const corrupt = join(directory, 'junit-unit-attempt-1-check-run-11-failed')
    mkdirSync(corrupt)
    writeFileSync(join(corrupt, 'artifact.zip'), 'invalid ZIP')

    assert.strictEqual(await runCollector(directory, 2), undefined)
  })
})
