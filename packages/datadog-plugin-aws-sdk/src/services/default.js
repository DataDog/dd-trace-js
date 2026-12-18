'use strict'

const { storage } = require('../../../datadog-core')
const { IS_SERVERLESS } = require('../../../dd-trace/src/serverless')
const BaseAwsSdkPlugin = require('../base')

class Default extends BaseAwsSdkPlugin {
  constructor (...args) {
    super(...args)

    if (!IS_SERVERLESS) return

    this.addSub('apm:aws:request:start:aws', ctx => {
      if (ctx.serviceIdentifier === 'kms' && ctx.currentStore?.span) {
        // The base start subscriber has created the store for this request.
        ctx.kmsPeerStore = storage('peerServerless').getStore()
      }
    })

    this.addSub('apm:aws:kms:request:endpoint', ({ ctx, hostname }) => {
      if (!ctx.kmsPeerStore) return

      ctx.currentStore.span.setTag('peer.service', hostname)
      ctx.kmsPeerStore.peerHostname = hostname
    })

    this.addSub('apm:aws:request:complete:aws', ({ kmsPeerStore }) => {
      if (kmsPeerStore) delete kmsPeerStore.peerHostname
    })
  }
}

module.exports = Default
