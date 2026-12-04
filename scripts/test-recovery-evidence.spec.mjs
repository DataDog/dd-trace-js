import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'

import { describe, it } from 'mocha'
import sinon from 'sinon'

import { decodeRecoveries, encodeRecoveries } from './test-recovery-evidence.mjs'

/**
 * @param {string} name
 */
function evidence (name) {
  return {
    runId: 42,
    attempt: 2,
    recoveries: [{ jobId: 11, retryJobId: 21, attempt: 1, file: 'test/unit.spec.js', suite: 'unit', name }],
  }
}

describe('test recovery evidence', () => {
  it('round trips ten bounded notices and rejects missing, duplicate, or excess chunks', () => {
    const ids = Array.from({ length: 1200 }, (_, index) => createHash('sha256').update(String(index)).digest('hex'))
    const expected = evidence(ids.slice(0, 800).join(''))
    const messages = encodeRecoveries(expected)

    assert.strictEqual(messages.length, 10)
    assert.ok(messages.every(message => message.length <= 4096))
    const annotations = messages.map(message => ({ message })).reverse()
    const other = { message: 'An unrelated notice' }
    assert.deepStrictEqual(decodeRecoveries([other, ...annotations]), expected)
    assert.strictEqual(decodeRecoveries(annotations.slice(1)), undefined)
    assert.strictEqual(decodeRecoveries([annotations[0], ...annotations]), undefined)
    assert.strictEqual(decodeRecoveries([{ message: messages[0].replace('1/10:', '1/11:') }]), undefined)
    assert.strictEqual(encodeRecoveries(evidence(ids.join(''))), undefined)
  })

  it('rejects evidence larger than the decoded size limit even if it fits in one notice', () => {
    const oversized = evidence('x'.repeat(1024 * 1024))
    assert.strictEqual(encodeRecoveries(oversized), undefined)

    const encoded = deflateRawSync(JSON.stringify(oversized)).toString('base64url')
    const warn = sinon.stub(console, 'warn')
    try {
      assert.strictEqual(decodeRecoveries([{ message: `dd-trace-recoveries-v1:1/1:${encoded}` }]), undefined)
      assert.strictEqual(warn.callCount, 1)
    } finally {
      warn.restore()
    }
  })
})
