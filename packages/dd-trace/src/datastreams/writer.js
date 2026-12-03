'use strict'

const zlib = require('zlib')
const pkg = require('../../../../package.json')
const log = require('../log')
const { identityGeneration, isFrozenError } = require('../microvm-lifecycle')
const request = require('../exporters/common/request')
const { encode: encodeMsgpack, MAX_SIZE: MAX_CHUNK_SIZE } = require('../msgpack')

function makeRequest (data, url, cb) {
  const options = {
    path: '/v0.1/pipeline_stats',
    method: 'POST',
    headers: {
      'Datadog-Meta-Lang': 'javascript',
      'Datadog-Meta-Tracer-Version': pkg.version,
      'Content-Type': 'application/msgpack',
      'Content-Encoding': 'gzip',
    },
    url,
  }

  log.debug('Request to the intake: %j', options)

  request(data, options, (err, res) => {
    cb(err, res)
  })
}

class DataStreamsWriter {
  constructor (config) {
    this._url = config.url
  }

  flush (payload) {
    if (!request.writable) {
      log.debug('Maximum number of active requests reached. Payload discarded: %j', payload)
      return
    }

    let encodedPayload
    try {
      encodedPayload = encodeMsgpack(payload)
    } catch (error) {
      if (error.code !== 'ERR_MSGPACK_CHUNK_OVERFLOW') throw error
      // The msgpack-encoded pipeline-stats payload exceeded the agent
      // intake cap. Dropping it locally is safer than letting the
      // RangeError crash the host process; the agent would reject the
      // oversized payload at the network boundary anyway.
      log.error('DataStreamsWriter dropped a payload that exceeded the %d byte chunk cap', MAX_CHUNK_SIZE)
      return
    }

    const generation = identityGeneration()
    zlib.gzip(encodedPayload, { level: 1 }, (err, compressedData) => {
      if (err) {
        log.error('Error zipping datastream', err)
        return
      }
      // A compression that spans the MicroVM snapshot must not send the payload from before it.
      if (generation !== identityGeneration()) return
      makeRequest(compressedData, this._url, (err, res) => {
        log.debug('Response from the agent:', res)
        if (err && !isFrozenError(err)) {
          log.error('Error sending datastream', err)
        }
      })
    })
  }

  setUrl (url) {
    try {
      url = new URL(url)
      this._url = url
    } catch (e) {
      log.warn(e.stack)
    }
  }
}

module.exports = {
  DataStreamsWriter,
}
