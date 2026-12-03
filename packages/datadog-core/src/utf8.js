'use strict'

/**
 * @param {string} value
 * @param {number} maxBytes The largest allowed UTF-8 byte length.
 */
function exceedsUtf8ByteLimit (value, maxBytes) {
  // UTF-8 uses one to three bytes per UTF-16 code unit.
  const length = value.length
  if (length * 3 <= maxBytes) return false

  return length > maxBytes || Buffer.byteLength(value, 'utf8') > maxBytes
}

module.exports = { exceedsUtf8ByteLimit }
