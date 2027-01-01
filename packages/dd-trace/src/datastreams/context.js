'use strict'

const { storage } = require('../../../datadog-core')
const { getLegacyMetadata, forkLegacyMetadata } = require('../../../datadog-core/src/legacy-scope')
const log = require('../log')

const legacyStorage = storage('legacy')

function getDataStreamsContext () {
  return getLegacyMetadata(legacyStorage.getActivation())?.dataStreamsContext || null
}

function setDataStreamsContext (dataStreamsContext) {
  log.debug('Setting new DSM Context: %j.', dataStreamsContext)

  // `undefined` clears: a message that carries no context must not inherit the previous message's.
  // The identity check keeps the common no-context case from allocating a store per message.
  const store = legacyStorage.getActivation()
  if (getLegacyMetadata(store)?.dataStreamsContext !== dataStreamsContext) {
    legacyStorage.enterWith(forkLegacyMetadata(store, 'dataStreamsContext', dataStreamsContext))
  }
}

module.exports = {
  getDataStreamsContext,
  setDataStreamsContext,
}
