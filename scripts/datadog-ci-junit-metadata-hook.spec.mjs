import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, it } from 'mocha'

const HOOK_PATH = fileURLToPath(new URL('datadog-ci-junit-metadata-hook.js', import.meta.url))

describe('datadog-ci-junit-metadata-hook', () => {
  let dir

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'junit-metadata-hook-'))
  })

  afterEach(() => {
    rmSync(dir, { force: true, recursive: true })
  })

  /**
   * @param {string} script
   * @param {Record<string, unknown>} [overrides]
   */
  function runWithHook (script, overrides) {
    const env = { ...process.env }
    delete env.DD_JUNIT_METADATA_MAP
    env.NODE_OPTIONS = `--require=${JSON.stringify(HOOK_PATH)}`
    if (overrides !== undefined) {
      const mapPath = join(dir, 'metadata-map.json')
      writeFileSync(mapPath, JSON.stringify(overrides))
      env.DD_JUNIT_METADATA_MAP = mapPath
    }
    return spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env })
  }

  it('rewrites cireport payloads per staged report without mutating shared base metadata', () => {
    const overrides = {
      'report-0': {
        reportName: 'node-22.0.0-junit',
        metadata: {
          'ci.pipeline.id': '111',
          'ci.pipeline.url': 'https://github.com/DataDog/dd-trace-js/actions/runs/111/attempts/1',
          'ci.job.id': '1001',
          'ci.job.url': 'https://github.com/DataDog/dd-trace-js/actions/runs/111/job/1001',
          'ci.job.name': 'openai',
          '_dd.ci.env_vars': JSON.stringify({
            GITHUB_SERVER_URL: 'https://github.com',
            GITHUB_REPOSITORY: 'DataDog/dd-trace-js',
            GITHUB_RUN_ID: '111',
            GITHUB_RUN_ATTEMPT: '1',
            DD_GITHUB_JOB_NAME: 'openai (latest)',
          }),
        },
        xpathTags: {
          'test.node_version': "/testcase/..//property[@name='node_version']/@value",
        },
      },
      'report-1': {
        reportName: 'node-22.0.0-junit',
        removeMetadataKeys: ['ci.pipeline.url'],
        xpathTags: {
          'test.node_version': "/testcase/..//property[@name='node_version']/@value",
          'ci.pipeline.url': "/testcase/..//property[@name='ci.pipeline.url']/@value",
        },
      },
    }

    const result = runWithHook(`
      const sharedSpanTags = {
        'ci.provider.name': 'github',
        'ci.pipeline.url': 'https://github.com/DataDog/dd-trace-js/actions/runs/',
        'ci.job.url': 'https://github.com/DataDog/dd-trace-js/commit/abc/checks',
        service: 'dd-trace-js-tests',
      }
      const makePayload = (name) => ({
        metadata: sharedSpanTags,
        tags: {},
        metrics: {},
        session: { tags: {}, metrics: {} },
        '_dd.cireport_version': '3',
        '_dd.hostname': 'runner',
        '_dd.report_name': name,
        '_dd.junitxml_xpath_tags': { 'test.node_version': 'base' },
      })
      const first = JSON.parse(JSON.stringify(makePayload('report-0')))
      const retry = JSON.parse(JSON.stringify(makePayload('report-0')))
      const second = JSON.parse(JSON.stringify(makePayload('report-1')))
      const unrelated = JSON.stringify({ a: 1, b: 2 }, ['a'], 2)
      process.stdout.write(JSON.stringify({ first, retry, second, sharedSpanTags, unrelated }))
    `, overrides)

    assert.equal(result.status, 0, result.stderr)
    const { first, retry, second, sharedSpanTags, unrelated } = JSON.parse(result.stdout)

    assert.equal(first['_dd.report_name'], 'node-22.0.0-junit')
    assert.equal(first.metadata['ci.provider.name'], 'github')
    assert.equal(first.metadata.service, 'dd-trace-js-tests')
    assert.equal(first.metadata['ci.job.id'], '1001')
    assert.equal(first.metadata['ci.job.url'], 'https://github.com/DataDog/dd-trace-js/actions/runs/111/job/1001')
    assert.deepEqual(first['_dd.junitxml_xpath_tags'], overrides['report-0'].xpathTags)
    assert.deepEqual(retry, first)

    assert.equal(second['_dd.report_name'], 'node-22.0.0-junit')
    assert.equal('ci.pipeline.url' in second.metadata, false)
    assert.equal('ci.job.id' in second.metadata, false)
    assert.equal(second.metadata['ci.job.url'], 'https://github.com/DataDog/dd-trace-js/commit/abc/checks')
    assert.deepEqual(second['_dd.junitxml_xpath_tags'], overrides['report-1'].xpathTags)

    assert.deepEqual(sharedSpanTags, {
      'ci.provider.name': 'github',
      'ci.pipeline.url': 'https://github.com/DataDog/dd-trace-js/actions/runs/',
      'ci.job.url': 'https://github.com/DataDog/dd-trace-js/commit/abc/checks',
      service: 'dd-trace-js-tests',
    })
    assert.equal(unrelated, '{\n  "a": 1\n}')
  })

  it('removes _dd.junitxml_xpath_tags when an override omits xpathTags', () => {
    const result = runWithHook(`
      const out = JSON.stringify({
        metadata: { service: 'dd-trace-js-tests' },
        '_dd.cireport_version': '3',
        '_dd.report_name': 'report-0',
        '_dd.junitxml_xpath_tags': { 'test.node_version': 'base' },
      })
      process.stdout.write(out)
    `, {
      'report-0': { reportName: 'junit' },
    })

    assert.equal(result.status, 0, result.stderr)
    const parsed = JSON.parse(result.stdout)
    assert.equal('_dd.junitxml_xpath_tags' in parsed, false)
  })

  it('fails loudly on natural exit when expected reports are never intercepted', () => {
    const result = runWithHook('JSON.stringify({ unrelated: true })', {
      'report-0': { reportName: 'junit' },
    })

    assert.equal(result.status, 1)
    assert.match(result.stderr, /intercepted 0 of 1 report/)
  })

  it('fails loudly on explicit process.exit(0) when expected reports are never intercepted', () => {
    const result = runWithHook('process.exit(0)', {
      'report-0': { reportName: 'junit' },
    })

    assert.equal(result.status, 1)
    assert.match(result.stderr, /intercepted 0 of 1 report/)
  })

  it('fails loudly when an unexpected cireport name is serialized', () => {
    const result = runWithHook(`
      JSON.stringify({ '_dd.cireport_version': '3', '_dd.report_name': 'report-0', metadata: {} })
      JSON.stringify({ '_dd.cireport_version': '3', '_dd.report_name': 'unexpected-name', metadata: {} })
    `, {
      'report-0': { reportName: 'junit' },
    })

    assert.equal(result.status, 1)
    assert.match(result.stderr, /unexpected report name\(s\): unexpected-name/)
  })

  it('preserves non-zero exit codes without emitting a misleading hook error', () => {
    const result = runWithHook('process.exitCode = 2', {
      'report-0': { reportName: 'junit' },
    })

    assert.equal(result.status, 2)
    assert.equal(result.stderr, '')
  })

  it('is a no-op when DD_JUNIT_METADATA_MAP is unset', () => {
    const result = runWithHook(`
      process.stdout.write(JSON.stringify({ '_dd.cireport_version': '3', '_dd.report_name': 'report-0' }))
    `)

    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), {
      '_dd.cireport_version': '3',
      '_dd.report_name': 'report-0',
    })
  })
})
