'use strict'

/**
 * @typedef {{ filename: string, bitmap?: Uint8Array | string }} WorkerFileCoverage
 * @typedef {string | number | WorkerFileCoverage} WorkerFileEntry
 */

// The tests of one test file mostly cover the same lines of the same files. So within one payload, a test worker
// numbers each file entry that has a line bitmap, in the order the entries appear, and sends a later entry with the
// same file and bitmap as that number. The main process puts the entries back before it encodes the records.

/**
 * Prepares the file entries of the coverage records a test worker sends to the main process.
 */
class CoverageFileEncoder {
  /** @type {Map<string, Map<string, number>>} */
  #numbers = new Map()
  #count = 0

  /**
   * Replaces each line bitmap with its base64 text, which crosses to the main process as one JSON string, where a
   * Buffer would be an array of numbers, and replaces each entry already sent in the payload with its number.
   *
   * @param {WorkerFileEntry[]} files
   */
  encode (files) {
    for (let i = 0; i < files.length; i++) {
      const file = /** @type {WorkerFileCoverage} */ (files[i])
      let bitmap = file?.bitmap
      if (bitmap instanceof Uint8Array) {
        bitmap = Buffer.from(bitmap.buffer, bitmap.byteOffset, bitmap.byteLength).toString('base64')
      } else if (typeof bitmap !== 'string') {
        continue
      }
      let numbers = this.#numbers.get(file.filename)
      if (numbers === undefined) {
        numbers = new Map()
        this.#numbers.set(file.filename, numbers)
      }
      const number = numbers.get(bitmap)
      if (number === undefined) {
        numbers.set(bitmap, this.#count++)
        files[i] = { filename: file.filename, bitmap }
      } else {
        files[i] = number
      }
    }
  }

  /**
   * Starts the numbering again. Call it when the records encoded so far have been sent as one payload.
   */
  reset () {
    this.#numbers.clear()
    this.#count = 0
  }
}

/**
 * Puts back, in place, the file entries a test worker sent as numbers in one payload.
 *
 * @template {{ files: WorkerFileEntry[] }} T
 * @param {T[]} coverages the parsed records of one payload, in the order the worker sent them
 * @returns {T[]}
 */
function decodeCoverageFiles (coverages) {
  /** @type {WorkerFileCoverage[]} */
  const entries = []
  for (const { files } of coverages) {
    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      if (typeof file === 'number') {
        files[i] = entries[file]
      } else if (typeof (/** @type {WorkerFileCoverage} */ (file)?.bitmap) === 'string') {
        entries.push(/** @type {WorkerFileCoverage} */ (file))
      }
    }
  }
  return coverages
}

module.exports = { CoverageFileEncoder, decodeCoverageFiles }
