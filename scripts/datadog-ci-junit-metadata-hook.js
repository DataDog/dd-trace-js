'use strict'

const { readFileSync, writeSync } = require('node:fs')

const mapPath = process.env.DD_JUNIT_METADATA_MAP

if (mapPath) {
  /**
   * @type {Record<string, {
   *   reportName: string,
   *   metadata?: Record<string, string>,
   *   removeMetadataKeys?: string[],
   *   xpathTags?: Record<string, string>,
   * }>}
   */
  const overrides = JSON.parse(readFileSync(mapPath, 'utf8'))
  const expectedCount = Object.keys(overrides).length
  const rewrittenNames = new Set()
  /** @type {string[]} */
  const unmatchedNames = []
  const originalStringify = JSON.stringify

  // `datadog-ci junit upload` serializes one `event.json` multipart part per report via
  // `JSON.stringify(custom)` in `@datadog/datadog-ci`'s `uploadJUnitXML`, applying one process-wide
  // `spanTags` and `xpathTags` to every file. Intercepting that serialization lets one `datadog-ci`
  // invocation upload an entire workflow run while preserving each report's originating job metadata.
  JSON.stringify = function datadogCiJunitMetadataStringify (value, replacer, space) {
    if (
      value &&
      typeof value === 'object' &&
      typeof value['_dd.cireport_version'] === 'string' &&
      typeof value['_dd.report_name'] === 'string'
    ) {
      const stagedName = value['_dd.report_name']
      if (!Object.hasOwn(overrides, stagedName)) {
        unmatchedNames.push(stagedName)
        return originalStringify.call(this, value, replacer, space)
      }

      const override = overrides[stagedName]
      const metadata = value.metadata && typeof value.metadata === 'object'
        ? { ...value.metadata }
        : {}

      if (override.removeMetadataKeys) {
        for (const key of override.removeMetadataKeys) {
          delete metadata[key]
        }
      }
      if (override.metadata) {
        Object.assign(metadata, override.metadata)
      }

      const rewritten = {
        ...value,
        metadata,
        '_dd.report_name': override.reportName,
      }
      if (override.xpathTags) {
        rewritten['_dd.junitxml_xpath_tags'] = override.xpathTags
      } else {
        delete rewritten['_dd.junitxml_xpath_tags']
      }

      rewrittenNames.add(stagedName)
      return originalStringify.call(this, rewritten, replacer, space)
    }

    return originalStringify.call(this, value, replacer, space)
  }

  process.on('exit', code => {
    if (code !== 0) return

    if (expectedCount > 0 && rewrittenNames.size === 0) {
      writeSync(
        2,
        `datadog-ci junit metadata hook intercepted 0 of ${expectedCount} report(s); ` +
        'datadog-ci may have changed how cireport payloads are serialized.\n'
      )
      process.exitCode = 1
      return
    }

    if (unmatchedNames.length > 0) {
      writeSync(
        2,
        `datadog-ci junit metadata hook saw ${unmatchedNames.length} unexpected report name(s): ` +
        `${unmatchedNames.join(', ')}.\n`
      )
      process.exitCode = 1
    }
  })
}
