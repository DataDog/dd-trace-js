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
      ctx.kmsPeerStore.peerServiceFallback = hostname
    })

    this.addSub('apm:aws:request:complete:aws', ({ kmsPeerStore }) => {
      if (kmsPeerStore) delete kmsPeerStore.peerServiceFallback
    })
  }

  /**
   * @param {{ operation: string }} request
   * @param {string} serviceIdentifier
   */
  operationFromRequest (request, serviceIdentifier) {
    if (serviceIdentifier !== 'kms') return super.operationFromRequest(request, serviceIdentifier)

    return this.operationName({
      id: 'aws',
      type: 'web',
      kind: 'client',
      awsService: serviceIdentifier,
    })
  }
}

module.exports = Default
