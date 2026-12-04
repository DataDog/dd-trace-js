'use strict'

const log = require('../log')
const { setRules } = require('./txn')

const PRODUCT = 'DSM_TXN_WATCH'

/**
 * Subscribes to DSM transaction watch rules.
 *
 * TODO: advertise a DSM_TXN_WATCH capability once the backend defines it (see remote_config/capabilities.js).
 *
 * @param {import('../remote_config')} rc
 */
function enable (rc) {
  rc.setProductHandler(PRODUCT, (action, conf, id) => {
    if (action === 'unapply') {
      setRules(id, undefined)
      log.debug('DSM transaction watch rules %s removed', id)
      return
    }
    const rules = conf?.rules
    if (!Array.isArray(rules)) {
      setRules(id, undefined)
      log.debug('DSM transaction watch config %s has no rules array; ignoring it', id)
      return
    }
    setRules(id, rules)
    log.debug('DSM transaction watch config %s applied with %d rule(s)', id, rules.length)
  })
}

module.exports = { enable, PRODUCT }
