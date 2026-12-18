'use strict'

// async_hooks puts this object on the resource. Only the noop snapshot is visible to logging.
class StoreHandle {
  #store
  noop

  /** @param {Record<string, unknown> | undefined} store */
  constructor (store) {
    this.#store = store
    this.noop = store?.noop
  }

  /** @param {object | undefined} handle */
  static resolve (handle) {
    return handle !== null && typeof handle === 'object' && #store in handle ? handle.#store : undefined
  }
}

module.exports = StoreHandle
