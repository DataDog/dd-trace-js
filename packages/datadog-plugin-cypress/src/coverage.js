'use strict'

const {
  getCoveredFilesFromCoverage,
  getLineCoverageBitmap,
  mergeCoverage,
} = require('../../dd-trace/src/plugins/util/test')

/**
 * @typedef {import('istanbul-lib-coverage').CoverageMap} CoverageMap
 * @typedef {import('istanbul-lib-coverage').FileCoverageData} FileCoverageData
 * @typedef {[filename: string, locations: number[], hits: number[], all: boolean]} StatementCoverage
 */

/**
 * Istanbul reindexes statements on merge. Only reuse positions if every range still matches.
 * @param {FileCoverageData} file
 * @param {number[]} locations
 */
function hasSameLayout (file, locations) {
  const map = file.statementMap
  if (Object.keys(map).length * 4 !== locations.length) return false
  for (let i = 0; i < locations.length; i += 4) {
    const { start, end } = map[i / 4]
    if (start.line !== locations[i] || start.column !== locations[i + 1] ||
        end.line !== locations[i + 2] || end.column !== locations[i + 3]) return false
  }
  return true
}

/**
 * @param {CoverageMap} session
 * @param {StatementCoverage} entry
 */
function mergeStatements (session, [filename, locations, hits, all]) {
  const previous = session.data[filename]
  if (!all && previous && hasSameLayout(previous, locations)) {
    for (let i = 0; i < hits.length; i++) previous.s[i] += hits[i]
    return
  }

  // Let Istanbul handle duplicate locations, placeholders and overlapping ranges across builds.
  const statementMap = {}
  for (let i = 0; i < hits.length; i++) {
    const offset = i * 4
    statementMap[i] = {
      start: { line: locations[offset], column: locations[offset + 1] },
      end: { line: locations[offset + 2], column: locations[offset + 3] },
    }
  }
  mergeCoverage({
    [filename]: { path: filename, statementMap, s: hits, all, fnMap: {}, f: {}, branchMap: {}, b: {} },
  }, session)
}

/**
 * @param {string | Record<string, FileCoverageData>} coverage
 * @param {CoverageMap | undefined} session
 * @param {boolean} collectTest
 * @returns {Array<{ filename: string, bitmap: Buffer }> | undefined}
 */
function collectCoverage (coverage, session, collectTest) {
  // An independently installed manual support file can still send the original Istanbul map.
  if (typeof coverage !== 'string') {
    if (session) mergeCoverage(coverage, session)
    return collectTest ? getCoveredFilesFromCoverage(coverage) : undefined
  }

  /** @type {StatementCoverage[]} */
  const entries = JSON.parse(coverage)
  const files = collectTest ? [] : undefined
  for (const entry of entries) {
    if (session) mergeStatements(session, entry)
    if (!files) continue

    const [filename, locations, hits] = entry
    const lines = Object.create(null)
    for (let i = 0; i < hits.length; i++) {
      if (hits[i]) lines[locations[i * 4]] = 1
    }
    const bitmap = getLineCoverageBitmap(lines, true)
    if (bitmap) files.push({ filename, bitmap })
  }
  return files
}

module.exports = collectCoverage
